import { createFileRoute } from '@tanstack/react-router';
import {
  PIPELINE_MODEL,
  taskView,
  videoStorageKey,
} from '@/routes/api/zombie/-pipeline';

import { getAuth } from '@/core/auth';
import {
  AITaskStatus,
  findTask,
  getModelTasksPage,
  purgeTask,
} from '@/modules/ai-tasks/service';
import { hasPermission } from '@/modules/rbac/service';
import { getStorage } from '@/modules/storage/service';
import { clearTaskPreviews } from '@/modules/zombie-preview/service';
import { respErr, respOk, respPage } from '@/lib/resp';

async function checkAdmin(request: Request) {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session?.user) throw new Error('Unauthorized');
  if (!(await hasPermission(session.user.id, 'admin.*'))) {
    throw new Error('Forbidden');
  }
}

async function GET({ request }: { request: Request }) {
  try {
    await checkAdmin(request);
    const params = new URL(request.url).searchParams;
    const { items, total } = await getModelTasksPage({
      model: PIPELINE_MODEL,
      page: Math.max(1, Number(params.get('page')) || 1),
      pageSize: Math.min(
        100,
        Math.max(1, Number(params.get('pageSize')) || 20)
      ),
      search: params.get('search')?.trim() || undefined,
    });
    return respPage(
      items.map(({ task, email }) => ({
        ...taskView(task),
        email,
        createdAt: new Date(task.createdAt).toISOString(),
      })),
      total
    );
  } catch (error: any) {
    return respErr(error?.message || 'Internal error');
  }
}

async function DELETE({ request }: { request: Request }) {
  try {
    await checkAdmin(request);
    const id = new URL(request.url).searchParams.get('id');
    const task = id ? await findTask(id) : undefined;
    if (!task || task.model !== PIPELINE_MODEL) {
      return respErr('Video not found');
    }
    if (
      task.status === AITaskStatus.PENDING ||
      task.status === AITaskStatus.PROCESSING
    ) {
      return respErr('This video is still being made. Try again once it ends');
    }

    // File first: if that fails the row stays, so the delete can be retried.
    if (task.status === AITaskStatus.SUCCESS) {
      const storage = await getStorage();
      if (storage) {
        await storage.deleteFile({ key: videoStorageKey(task.id) });
      } else if (!String(task.taskResult ?? '').includes('"temporary":true')) {
        return respErr('Storage is not configured, the file was not deleted');
      }
    }
    await clearTaskPreviews(task.id);
    await purgeTask(task.id);
    return respOk();
  } catch (error: any) {
    return respErr(error?.message || 'Internal error');
  }
}

export const Route = createFileRoute('/api/admin/videos')({
  server: { handlers: { GET, DELETE } },
});
