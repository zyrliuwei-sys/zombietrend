/**
 * Content screening via SeeAPI's NSFW filters, at every step of a clip:
 * the optional note, both uploaded photos, the generated scene still and the
 * finished video.
 *
 * Off until `seeapi_api_key` is set in admin settings. Once on it is strict:
 * anything that can't be checked (outage, timeout, unreadable file) is held
 * back, so nothing unscreened slips through while we claim to screen.
 * Media goes in as links, which SeeAPI says it doesn't keep a copy of.
 * @docs https://www.seeapi.com/docs/nsfw-filter-2/image-moderation
 * @docs https://www.seeapi.com/docs/text-nsfw-filter/text-moderation
 * @docs https://www.seeapi.com/docs/video-nsfw-filter/video-moderation
 */

import { SEEAPI_DEFAULT_BASE_URL } from '@/config/seeapi';
import { getUuid } from '@/lib/hash';

export const PHOTO_BLOCKED = 'PHOTO_BLOCKED';
export const PHOTO_CHECK_FAILED = 'PHOTO_CHECK_FAILED';

type Configs = Record<string, string>;
type Context = { userId?: string | null; ipHash?: string; taskId?: string };

const POLL_MS = 1500;
const TIMEOUT_MS = 30_000;

// The stories are about zombies, so the stricter default (0.3) would refuse
// harmless notes; graphic wording is already caught by the keyword filter.
const TEXT_THRESHOLD = 0.5;
// Sampled across an 8-15 s clip (the API allows 8-32).
const VIDEO_FRAMES = 16;

type Inference = {
  id?: string;
  status?: string;
  result?: {
    data?: {
      flagged?: boolean;
      // Labels per group for images, a verdict per category for text.
      categories?: Record<string, string[] | { flagged?: boolean }>;
      output?: {
        sampling_complete?: boolean;
        frames?: { nsfw?: string[]; special?: string[] }[];
      } | null;
      reason?: string;
    };
  } | null;
  error?: { code?: string; message?: string } | null;
};

export function contentScreeningEnabled(configs: Configs) {
  return (
    !!configs.seeapi_api_key && configs.photo_screening_enabled !== 'false'
  );
}

async function call(
  configs: Configs,
  path: string,
  init?: RequestInit,
  timeoutMs = TIMEOUT_MS
) {
  // Fixed host: visitors' content and the key must never go anywhere else.
  const response = await fetch(`${SEEAPI_DEFAULT_BASE_URL}${path}`, {
    ...init,
    signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    headers: {
      Authorization: `Bearer ${configs.seeapi_api_key}`,
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  });
  if (!response.ok) {
    throw new Error(`content check request failed: ${response.status}`);
  }
  return (await response.json()) as Inference;
}

function submit(
  configs: Configs,
  model: string,
  endpoint: string,
  input: Record<string, unknown>
) {
  return call(configs, '/v1/inferences', {
    method: 'POST',
    headers: { 'Idempotency-Key': getUuid() },
    body: JSON.stringify({ model, endpoint, provider: 'seeapi', input }),
  });
}

const isRunning = (task: Inference) =>
  task.status === 'processing' || task.status === 'queued';

/** Labels a finished check raised (empty = passed). Throws without a verdict. */
function flaggedLabels(task: Inference): string[] {
  const data = task.result?.data;
  if (task.status !== 'succeeded' || typeof data?.flagged !== 'boolean') {
    throw new Error(`content check failed: ${task.error?.code ?? task.status}`);
  }
  if (!data.flagged) return [];
  const labels = [
    ...Object.entries(data.categories ?? {}).flatMap(([name, value]) =>
      Array.isArray(value) ? value : value?.flagged ? [name] : []
    ),
    ...(data.output?.frames ?? []).flatMap((frame) => [
      ...(frame.nsfw ?? []),
      ...(frame.special ?? []),
    ]),
  ];
  return labels.length ? [...new Set(labels)] : [data.reason ?? 'flagged'];
}

/** Submit a check and wait for its verdict. */
async function check(
  configs: Configs,
  model: string,
  endpoint: string,
  input: Record<string, unknown>
) {
  const deadline = Date.now() + TIMEOUT_MS;
  let task = await submit(configs, model, endpoint, input);
  const id = task.id;
  while (isRunning(task)) {
    if (!id) throw new Error('content check returned no task id');
    if (Date.now() + POLL_MS >= deadline) {
      throw new Error('content check timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    task = await call(
      configs,
      `/v1/inferences/${encodeURIComponent(id)}`,
      undefined,
      deadline - Date.now()
    );
  }
  return flaggedLabels(task);
}

const checkImage = (configs: Configs, imageUrl: string) =>
  check(configs, 'nsfw-filter-2', 'image-moderation', {
    image_url: imageUrl,
    strict_special_care: true,
  });

// Search the logs for "refused" to follow up (ban, report) by account.
function logRefusal(what: string, labels: string[], context: Context) {
  console.error(`[content-safety] ${what} refused`, labels, context);
}

/** Screen the optional note: null = fine (or nothing to check). */
export async function screenText(
  text: string | undefined,
  configs: Configs,
  context: Context
): Promise<'blocked' | 'unavailable' | null> {
  const note = text?.trim();
  if (!note || !contentScreeningEnabled(configs)) return null;
  try {
    const labels = await check(configs, 'text-nsfw-filter', 'text-moderation', {
      text: note,
      threshold: TEXT_THRESHOLD,
    });
    if (!labels.length) return null;
    logRefusal('note', labels, context);
    return 'blocked';
  } catch (error) {
    console.error('[content-safety] note screening unavailable', error);
    return 'unavailable';
  }
}

/** Null when every photo passes, otherwise the error code to return. */
export async function screenPhotos(
  imageUrls: string[],
  configs: Configs,
  context: Context
): Promise<typeof PHOTO_BLOCKED | typeof PHOTO_CHECK_FAILED | null> {
  if (!contentScreeningEnabled(configs)) return null;
  try {
    const labels = (
      await Promise.all(imageUrls.map((url) => checkImage(configs, url)))
    ).flat();
    if (!labels.length) return null;
    logRefusal('photo', labels, context);
    return PHOTO_BLOCKED;
  } catch (error) {
    console.error('[content-safety] photo screening unavailable', error);
    return PHOTO_CHECK_FAILED;
  }
}

/** Screen a generated still. Throws when no verdict could be had. */
export async function screenScene(
  imageUrl: string,
  configs: Configs,
  context: Context
): Promise<'passed' | 'blocked'> {
  if (!contentScreeningEnabled(configs)) return 'passed';
  const labels = await checkImage(configs, imageUrl);
  if (!labels.length) return 'passed';
  logRefusal('scene', labels, context);
  return 'blocked';
}

/** Start screening a finished video; poll the returned id. */
export async function startVideoCheck(videoUrl: string, configs: Configs) {
  const task = await submit(configs, 'video-nsfw-filter', 'video-moderation', {
    video_url: videoUrl,
    num_frames: VIDEO_FRAMES,
    strict_special_care: true,
    return_frames: 'none',
  });
  if (!task.id) throw new Error('content check returned no task id');
  return task.id;
}

/** Poll a video check. Throws when it ended without a full verdict. */
export async function readVideoCheck(
  checkId: string,
  configs: Configs,
  context: Context
): Promise<'pending' | 'passed' | 'blocked'> {
  const task = await call(
    configs,
    `/v1/inferences/${encodeURIComponent(checkId)}`
  );
  if (isRunning(task)) return 'pending';
  const labels = flaggedLabels(task);
  if (labels.length) {
    logRefusal('video', labels, context);
    return 'blocked';
  }
  // A clean verdict on only part of the frames is not a clean video.
  if (task.result?.data?.output?.sampling_complete !== true) {
    throw new Error('content check covered only part of the video');
  }
  return 'passed';
}
