/**
 * Photo screening via SeeAPI's NSFW Filter 2.0, run on both uploaded photos
 * before anything is generated or charged.
 *
 * Off until `seeapi_api_key` is set in admin settings. Once on it is strict:
 * a photo that can't be checked (outage, timeout, unreadable image) is
 * refused, so nothing unscreened slips through while we claim to screen.
 * Photos go in as links, which SeeAPI says it doesn't keep a copy of.
 * @docs https://www.seeapi.com/docs/nsfw-filter-2/image-moderation
 */

import { SEEAPI_DEFAULT_BASE_URL } from '@/config/seeapi';
import { getUuid } from '@/lib/hash';

export const PHOTO_BLOCKED = 'PHOTO_BLOCKED';
export const PHOTO_CHECK_FAILED = 'PHOTO_CHECK_FAILED';

const POLL_MS = 1500;
const TIMEOUT_MS = 30_000;

type Inference = {
  id?: string;
  status?: string;
  result?: {
    data?: {
      flagged?: boolean;
      categories?: { nsfw?: string[]; special_care?: string[] };
    };
  } | null;
  error?: { code?: string; message?: string } | null;
};

export function photoScreeningEnabled(configs: Record<string, string>) {
  return (
    !!configs.seeapi_api_key && configs.photo_screening_enabled !== 'false'
  );
}

async function checkPhoto(
  imageUrl: string,
  baseUrl: string,
  apiKey: string
): Promise<string[]> {
  const deadline = Date.now() + TIMEOUT_MS;
  const call = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...init?.headers,
      },
    });
    if (!response.ok) {
      throw new Error(`photo check request failed: ${response.status}`);
    }
    return (await response.json()) as Inference;
  };

  let task = await call('/v1/inferences', {
    method: 'POST',
    headers: { 'Idempotency-Key': getUuid() },
    body: JSON.stringify({
      model: 'nsfw-filter-2',
      endpoint: 'image-moderation',
      provider: 'seeapi',
      input: { image_url: imageUrl, strict_special_care: true },
    }),
  });
  const id = task.id;
  if (!id) throw new Error('photo check returned no task id');

  while (task.status === 'processing') {
    if (Date.now() + POLL_MS >= deadline) {
      throw new Error('photo check timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    task = await call(`/v1/inferences/${encodeURIComponent(id)}`);
  }

  const data = task.result?.data;
  if (task.status !== 'succeeded' || typeof data?.flagged !== 'boolean') {
    throw new Error(`photo check failed: ${task.error?.code ?? task.status}`);
  }
  if (!data.flagged) return [];
  const labels = [
    ...(data.categories?.nsfw ?? []),
    ...(data.categories?.special_care ?? []),
  ];
  return labels.length ? labels : ['flagged'];
}

/** Null when every photo passes, otherwise the error code to return. */
export async function screenPhotos(
  imageUrls: string[],
  configs: Record<string, string>,
  context: { userId?: string | null; ipHash: string }
): Promise<typeof PHOTO_BLOCKED | typeof PHOTO_CHECK_FAILED | null> {
  if (!photoScreeningEnabled(configs)) return null;
  // Fixed host: visitors' photos and the key must never go anywhere else.
  const baseUrl = SEEAPI_DEFAULT_BASE_URL;
  try {
    const labels = (
      await Promise.all(
        imageUrls.map((url) => checkPhoto(url, baseUrl, configs.seeapi_api_key))
      )
    ).flat();
    if (!labels.length) return null;
    // Search the logs for this line to follow up (ban, report) by account.
    console.error('[content-safety] photo refused', labels, context);
    return PHOTO_BLOCKED;
  } catch (error) {
    console.error('[content-safety] photo screening unavailable', error);
    return PHOTO_CHECK_FAILED;
  }
}
