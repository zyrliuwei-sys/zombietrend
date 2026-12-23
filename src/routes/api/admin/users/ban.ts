import { createFileRoute } from '@tanstack/react-router';
import { eq } from 'drizzle-orm';

import { getAuth } from '@/core/auth';
import { db } from '@/core/db';
import { user } from '@/config/db/schema';
import { banUser, unbanUser } from '@/modules/moderation/service';
import { hasPermission } from '@/modules/rbac/service';
import { respErr, respOk } from '@/lib/resp';

// Ban (`banned: true`, reason required) or unban an account.
async function POST({ request }: { request: Request }) {
  try {
    const session = await getAuth().api.getSession({
      headers: request.headers,
    });
    if (!session?.user) return respErr('Unauthorized');
    if (!(await hasPermission(session.user.id, 'admin.*'))) {
      return respErr('Forbidden');
    }

    const body = await request.json().catch(() => ({}));
    const userId = typeof body?.userId === 'string' ? body.userId : '';
    if (!userId || typeof body?.banned !== 'boolean') {
      return respErr('Invalid request');
    }

    const [target] = await db()
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1);
    if (!target) return respErr('User not found');

    if (!body.banned) {
      await unbanUser(userId);
      return respOk();
    }

    const reason =
      typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    if (!reason) return respErr('Reason is required');
    // Admins lose their role first; also stops anyone locking themselves out.
    if (await hasPermission(userId, 'admin.*')) {
      return respErr('Admin accounts cannot be banned');
    }
    await banUser({ userId, reason, bannedBy: session.user.id });
    return respOk();
  } catch (error: any) {
    return respErr(error?.message || 'Internal error');
  }
}

export const Route = createFileRoute('/api/admin/users/ban')({
  server: { handlers: { POST } },
});
