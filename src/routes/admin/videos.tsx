import { useEffect, useState } from 'react';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import {
  apiDelete,
  apiGet,
  pageQuery,
  type PageResult,
} from '@/lib/api-client';
import { formatDateTime } from '@/lib/time';
import { m } from '@/paraglide/messages.js';
import { DataTable, type Column } from '@/components/data-table';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

interface Video {
  id: string;
  email: string | null;
  status: string;
  videoUrl: string | null;
  createdAt: string;
}

const PAGE_SIZE = 20;

function VideosPage() {
  const queryClient = useQueryClient();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [deleting, setDeleting] = useState<Video | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const listQuery = useQuery({
    queryKey: ['admin-videos', page, debouncedSearch],
    queryFn: () =>
      apiGet<PageResult<Video>>(
        pageQuery('/api/admin/videos', {
          page,
          pageSize: PAGE_SIZE,
          search: debouncedSearch,
        })
      ),
    placeholderData: keepPreviousData,
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) =>
      apiDelete(`/api/admin/videos?id=${encodeURIComponent(id)}`),
    onSuccess: () => {
      toast.success(m['admin.videos.deleted']());
      setDeleting(null);
      queryClient.invalidateQueries({ queryKey: ['admin-videos'] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const columns: Column<Video>[] = [
    {
      header: m['admin.videos.id_col'](),
      cell: (v) => <span className="font-mono text-xs">{v.id}</span>,
    },
    { header: m['admin.users.email_col'](), cell: (v) => v.email ?? '—' },
    { header: m['admin.videos.status_col'](), cell: (v) => v.status },
    {
      header: m['admin.videos.created_col'](),
      cell: (v) => (
        <span className="text-muted-foreground">
          {formatDateTime(v.createdAt)}
        </span>
      ),
    },
    {
      header: m['admin.users.actions_col'](),
      className: 'w-[140px]',
      cell: (v) => (
        <div className="flex items-center gap-2">
          {v.videoUrl && (
            <a
              href={v.videoUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm underline underline-offset-4"
            >
              {m['admin.videos.watch']()}
            </a>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label={m['admin.videos.delete']()}
            disabled={v.status === 'pending' || v.status === 'processing'}
            onClick={() => setDeleting(v)}
          >
            <Trash2 className="size-4" />
          </Button>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-bold">{m['admin.videos.title']()}</h1>
        <p className="text-muted-foreground">
          {m['admin.videos.description']()}
        </p>
      </div>
      <Card>
        <CardContent>
          <DataTable
            columns={columns}
            data={listQuery.data?.items ?? []}
            total={listQuery.data?.total ?? 0}
            page={page}
            pageSize={PAGE_SIZE}
            onPageChange={setPage}
            rowKey={(v) => v.id}
            emptyText={m['admin.videos.empty']()}
            search={search}
            onSearchChange={setSearch}
            searchPlaceholder={m['admin.videos.search']()}
            onRefresh={() => listQuery.refetch()}
            loading={listQuery.isFetching}
          />
        </CardContent>
      </Card>

      <Dialog open={!!deleting} onOpenChange={(v) => !v && setDeleting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{m['admin.videos.delete']()}</DialogTitle>
            <DialogDescription>
              {m['admin.videos.delete_description']()}
            </DialogDescription>
          </DialogHeader>
          <p className="font-mono text-xs break-all">
            {deleting?.id} · {deleting?.email}
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)}>
              {m['admin.roles.cancel']()}
            </Button>
            <Button
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => deleting && deleteMutation.mutate(deleting.id)}
            >
              {m['admin.videos.delete']()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export const Route = createFileRoute('/admin/videos')({
  component: VideosPage,
});
