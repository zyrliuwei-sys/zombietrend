/**
 * Content-moderation records: account bans and the photo-permission
 * confirmation every generation from uploaded photos must carry.
 */

import { eq, inArray } from 'drizzle-orm';

import { db } from '@/core/db';
import { photoConsent, session, userBan } from '@/config/db/schema';
import { getUuid } from '@/lib/hash';

/**
 * Wording the visitor confirmed (`zombie.create.consent`). Bump it whenever
 * that text changes, so a record always points at what was agreed to.
 */
export const CONSENT_VERSION = '2026-12-23';
export const CONSENT_REQUIRED =
  'Please confirm you have permission to use these photos and that no one pictured is under 18';

export async function recordPhotoConsent(params: {
  userId?: string | null;
  ipHash: string;
  previewId?: string;
}): Promise<string> {
  const id = getUuid();
  await db()
    .insert(photoConsent)
    .values({
      id,
      userId: params.userId ?? null,
      ipHash: params.ipHash,
      previewId: params.previewId ?? null,
      version: CONSENT_VERSION,
      createdAt: new Date(),
    });
  return id;
}

/** Ban an account and sign it out everywhere. Idempotent. */
export async function banUser(params: {
  userId: string;
  reason: string;
  bannedBy: string;
}) {
  const { userId, reason, bannedBy } = params;
  if (!(await isUserBanned(userId))) {
    await db()
      .insert(userBan)
      .values({ userId, reason, bannedBy, createdAt: new Date() });
  }
  await db().delete(session).where(eq(session.userId, userId));
}

export async function unbanUser(userId: string) {
  await db().delete(userBan).where(eq(userBan.userId, userId));
}

export async function isUserBanned(userId: string) {
  const [row] = await db()
    .select({ userId: userBan.userId })
    .from(userBan)
    .where(eq(userBan.userId, userId))
    .limit(1);
  return !!row;
}

/** Ban reasons keyed by user id, for the given users. */
export async function getBans(userIds: string[]): Promise<Map<string, string>> {
  if (!userIds.length) return new Map();
  const rows: { userId: string; reason: string }[] = await db()
    .select({ userId: userBan.userId, reason: userBan.reason })
    .from(userBan)
    .where(inArray(userBan.userId, userIds));
  return new Map(rows.map((r) => [r.userId, r.reason]));
}
