import { createFileRoute } from '@tanstack/react-router';

import { evolinkFromConfigs } from '@/core/ai/evolink';
import { getAuth } from '@/core/auth';
import { getAllConfigs } from '@/modules/config/service';
import { screenPhotos } from '@/modules/content-safety/screening';
import { screenPrompt } from '@/modules/content-safety/service';
import {
  CONSENT_REQUIRED,
  recordPhotoConsent,
} from '@/modules/moderation/service';
import { hasPermission } from '@/modules/rbac/service';
import {
  countAllPreviews,
  countVisitorPreviews,
  createPreview,
  findPreview,
  PreviewStatus,
  updatePreview,
} from '@/modules/zombie-preview/service';
import { enforceMinIntervalRateLimit } from '@/lib/rate-limit';
import { respData, respErr } from '@/lib/resp';

import {
  DIRECTION_BLOCKED,
  isBlockedDirection,
  refuseNote,
} from './-direction-filter';
import {
  advancePreview,
  buildScenePrompt,
  isSceneQuality,
  parseSceneInput,
  previewImageModel,
  submitScene,
} from './-pipeline';
import {
  deviceCookie,
  FREE_PREVIEW_PAUSED,
  FREE_PREVIEW_USED,
  isHeld,
  previewLimits,
  visitor,
} from './-preview';
import {
  ensureProviderFunds,
  SERVICE_BUSY,
  userFacingError,
} from './-provider-funds';

type PreviewRow = NonNullable<Awaited<ReturnType<typeof findPreview>>>;

// The provider URL never reaches the browser: the still is served through
// /api/zombie/preview-image so the client can only show it watermarked.
function previewView(row: PreviewRow) {
  const status = isHeld(row)
    ? PreviewStatus.PENDING
    : (row.status as 'pending' | 'success' | 'failed');
  return {
    id: row.id,
    status: status as 'pending' | 'success' | 'failed',
    size: row.size,
    imageUrl:
      status === PreviewStatus.SUCCESS
        ? `/api/zombie/preview-image?id=${row.id}`
        : null,
    animatedTaskId: row.taskId,
    error: row.error,
  };
}

async function isAdmin(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  const userId = session?.user?.id ?? null;
  return {
    userId,
    admin: userId ? await hasPermission(userId, 'admin.*') : false,
  };
}

// Free previews one IP may use per day, as a multiple of the per-visitor limit.
const IP_SHARE = 5;

async function freeLeft(
  request: Request,
  configs: Record<string, string>,
  ids: { ipHash: string; deviceId: string },
  admin: boolean
) {
  if (admin) return { left: 1, reason: null };
  const { dailyCap, perVisitor } = previewLimits(configs);
  if (!dailyCap || !perVisitor || !configs.evolink_api_key) {
    return { left: 0, reason: FREE_PREVIEW_PAUSED };
  }
  if ((await countAllPreviews()) >= dailyCap) {
    return { left: 0, reason: FREE_PREVIEW_PAUSED };
  }
  // Per device, with a looser per-IP ceiling: many real visitors share one
  // IP (mobile carrier NAT, offices, campuses), so an IP alone mustn't use up
  // everyone's free try. The ceiling still bounds cookie-clearing reruns.
  const used = await countVisitorPreviews(ids.ipHash, ids.deviceId);
  const left = Math.max(
    0,
    Math.min(perVisitor - used.device, perVisitor * IP_SHARE - used.ip)
  );
  return { left, reason: left ? null : FREE_PREVIEW_USED };
}

function withDevice(
  response: Response,
  ids: { deviceId: string; isNewDevice: boolean },
  request: Request
) {
  if (ids.isNewDevice) {
    response.headers.append('Set-Cookie', deviceCookie(ids.deviceId, request));
  }
  return response;
}

// GET ?id=… polls a preview; without an id it reports today's free quota.
async function GET({ request }: { request: Request }) {
  try {
    const id = new URL(request.url).searchParams.get('id');
    const configs = await getAllConfigs();

    if (!id) {
      const ids = visitor(request);
      const { admin } = await isAdmin(request);
      const quota = await freeLeft(request, configs, ids, admin);
      return withDevice(respData(quota), ids, request);
    }

    let row = await findPreview(id);
    if (!row) return respErr('Preview not found');

    const provider = evolinkFromConfigs(configs);
    if (provider && row.status === PreviewStatus.PENDING && row.requestId) {
      await advancePreview(row, provider);
      row = (await findPreview(id))!;
    }

    return respData(previewView(row));
  } catch (error: any) {
    return respErr(error?.message || 'Query failed');
  }
}

async function POST({ request }: { request: Request }) {
  const limited = enforceMinIntervalRateLimit(request, {
    intervalMs: 10_000,
    keyPrefix: 'zombie-preview',
  });
  if (limited) return limited;

  try {
    const input = parseSceneInput(await request.json());
    if (!input) return respErr('Two JPG, PNG or WebP photos are required');
    if (!input.consent) return respErr(CONSENT_REQUIRED);
    if (isBlockedDirection(input.direction)) {
      return respErr(DIRECTION_BLOCKED);
    }

    const configs = await getAllConfigs();
    if (!(await screenPrompt(input.direction, configs)).allowed) {
      return respErr(DIRECTION_BLOCKED);
    }
    const ids = visitor(request);
    const { userId, admin } = await isAdmin(request);
    const quota = await freeLeft(request, configs, ids, admin);
    if (!quota.left) {
      return withDevice(respErr(quota.reason!), ids, request);
    }

    const provider = evolinkFromConfigs(configs);
    if (!provider) return respErr(FREE_PREVIEW_PAUSED);
    if (!(await ensureProviderFunds(provider, { sceneOnly: true }))) {
      return withDevice(respErr(SERVICE_BUSY), ids, request);
    }

    const refusedNote = await refuseNote(input.direction, configs, {
      userId,
      ipHash: ids.ipHash,
    });
    if (refusedNote) return withDevice(respErr(refusedNote), ids, request);

    const photoUrls = await Promise.all(
      input.photos.map((photo) => provider.toPublicUrl(photo))
    );
    const refused = await screenPhotos(photoUrls, configs, {
      userId,
      ipHash: ids.ipHash,
    });
    if (refused) return withDevice(respErr(refused), ids, request);

    // Seedream has one flat quality tier at full 720×1280, so the still is
    // stored as 'high' and animated as-is. Re-rendering a real face through
    // gpt-image-2 is more likely to trigger the provider's safety filter.
    const model = previewImageModel(configs);
    const quality = !model.startsWith('gpt-image')
      ? 'high'
      : isSceneQuality(configs.zombie_preview_quality)
        ? configs.zombie_preview_quality
        : 'low';
    const row = await createPreview({
      ipHash: ids.ipHash,
      deviceId: ids.deviceId,
      userId,
      size: input.size,
      style: input.style,
      quality,
    });

    try {
      await recordPhotoConsent({
        userId,
        ipHash: ids.ipHash,
        previewId: row.id,
      });
      const requestId = await submitScene(
        provider,
        photoUrls,
        buildScenePrompt(input.direction, input.size, input.style),
        input.size,
        quality,
        model
      );
      await updatePreview(row.id, { requestId });
    } catch (error: any) {
      const message = await userFacingError(error, 'Preview failed');
      await updatePreview(row.id, {
        status: PreviewStatus.FAILED,
        error: message,
      });
      if (message === SERVICE_BUSY) return respErr(SERVICE_BUSY);
      throw error;
    }

    return withDevice(
      respData(previewView({ ...row, status: PreviewStatus.PENDING })),
      ids,
      request
    );
  } catch (error: any) {
    return respErr(error?.message || 'Preview failed');
  }
}

export const Route = createFileRoute('/api/zombie/preview')({
  server: { handlers: { GET, POST } },
});
