import { createFileRoute } from '@tanstack/react-router';

import { AIMediaType } from '@/core/ai';
import { evolinkFromConfigs } from '@/core/ai/evolink';
import { getAuth } from '@/core/auth';
import {
  DEFAULT_CLIP_LENGTH,
  isClipLength,
  resolveClipCreditsFor,
  videoResolutionFor,
} from '@/config/zombie-pricing';
import {
  AITaskStatus,
  createTask,
  mergeTaskInfo,
} from '@/modules/ai-tasks/service';
import { getAllConfigs } from '@/modules/config/service';
import { screenPhotos } from '@/modules/content-safety/screening';
import { screenPrompt } from '@/modules/content-safety/service';
import { getBalance } from '@/modules/credits/service';
import {
  CONSENT_REQUIRED,
  recordPhotoConsent,
} from '@/modules/moderation/service';
import { hasPermission } from '@/modules/rbac/service';
import { respData, respErr } from '@/lib/resp';

import {
  DIRECTION_BLOCKED,
  isBlockedDirection,
  refuseNote,
} from './-direction-filter';
import {
  buildScenePrompt,
  fail,
  parseSceneInput,
  PIPELINE_MODEL,
  sceneImageModel,
  submitScene,
  taskView,
  videoSceneQuality,
  videoSpecFor,
} from './-pipeline';
import { visitor } from './-preview';
import {
  ensureProviderFunds,
  isOutOfFunds,
  SERVICE_BUSY,
} from './-provider-funds';

async function POST({ request }: { request: Request }) {
  try {
    const auth = getAuth();
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session?.user) return respErr('Unauthorized');

    const body = await request.json();
    const input = parseSceneInput(body);
    if (!input) return respErr('Two JPG, PNG or WebP photos are required');
    if (!input.consent) return respErr(CONSENT_REQUIRED);
    if (isBlockedDirection(input.direction)) {
      return respErr(DIRECTION_BLOCKED);
    }
    const { photos, direction, size, memory, style } = input;

    const configs = await getAllConfigs();
    if (!(await screenPrompt(direction, configs)).allowed) {
      return respErr(DIRECTION_BLOCKED);
    }

    // Admins generate free; everyone else pays 7× the Evolink cost in credits.
    // Checked first so an unpaid user always lands on the paywall.
    const isAdmin = await hasPermission(session.user.id, 'admin.*');
    const length = isClipLength(body?.length)
      ? body.length
      : DEFAULT_CLIP_LENGTH;
    const price = resolveClipCreditsFor(configs, length);
    if (!isAdmin && (await getBalance(session.user.id)) < price) {
      return respErr('Insufficient credits');
    }

    const provider = evolinkFromConfigs(configs);
    if (!provider) return respErr('Generation is not configured');
    if (
      !(await ensureProviderFunds(provider, {
        length,
        resolution: videoResolutionFor(configs),
      }))
    ) {
      return respErr(SERVICE_BUSY);
    }
    const videoSpec = videoSpecFor(configs, length, memory, direction, style);

    const prompt = buildScenePrompt(direction, size, style);
    const { ipHash } = visitor(request);
    const consentId = await recordPhotoConsent({
      userId: session.user.id,
      ipHash,
    });
    // Before the task exists, so a refused note or photo never costs credits.
    const refusedNote = await refuseNote(direction, configs, {
      userId: session.user.id,
      ipHash,
    });
    if (refusedNote) return respErr(refusedNote);
    const photoUrls = await Promise.all(
      photos.map((photo) => provider.toPublicUrl(photo))
    );
    const refused = await screenPhotos(photoUrls, configs, {
      userId: session.user.id,
      ipHash,
    });
    if (refused) return respErr(refused);
    const task = await createTask({
      userId: session.user.id,
      mediaType: AIMediaType.VIDEO,
      provider: 'evolink',
      model: PIPELINE_MODEL,
      prompt,
      costCredits: isAdmin ? 0 : price,
    });

    try {
      const imageRequestId = await submitScene(
        provider,
        photoUrls,
        prompt,
        size,
        videoSceneQuality(configs),
        sceneImageModel(configs)
      );
      await mergeTaskInfo(task.id, { imageRequestId, videoSpec, consentId });
    } catch (error: any) {
      await fail(task.id, error?.message || 'Generate failed');
      if (isOutOfFunds(error)) return respErr(SERVICE_BUSY);
      throw error;
    }

    return respData(taskView({ ...task, status: AITaskStatus.PENDING }));
  } catch (error: any) {
    return respErr(error?.message || 'Generate failed');
  }
}

export const Route = createFileRoute('/api/zombie/generate')({
  server: { handlers: { POST } },
});
