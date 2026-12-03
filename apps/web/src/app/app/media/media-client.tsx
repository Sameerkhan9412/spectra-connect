'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Badge, Button, Card, Select } from '@/components/ui';
import { CLIENT_RULES, uploadMedia } from '@/lib/upload-media';
import { deleteMediaAction, listMediaAction, type MediaList } from '@/server/media-actions';

type Asset = MediaList['assets'][number];

const STATUS_TONE: Record<string, 'success' | 'warning' | 'danger' | 'neutral'> = {
  available: 'success',
  quarantined: 'warning',
  pending_upload: 'warning',
  rejected: 'danger',
};

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const CATEGORY_LABEL: Record<string, string> = {
  library: 'Library',
  attachment: 'Sent attachment',
  inbound: 'Received',
};

/** UX 5.8: upload, filter, preview and delete; unscanned files are never previewed (BR-026). */
export function MediaClient({ initial }: { initial: MediaList }) {
  const [data, setData] = useState(initial);
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [message, setMessage] = useState<{
    tone: 'success' | 'danger' | 'info';
    text: string;
  } | null>(null);
  const [preview, setPreview] = useState<Asset | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Asset | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const load = useCallback(async (k: string, st: string) => {
    const r = await listMediaAction({ ...(k ? { kind: k } : {}), ...(st ? { status: st } : {}) });
    if (r.ok) setData(r.value);
  }, []);
  const refresh = useCallback(() => load(kind, status), [load, kind, status]);

  // Files being checked update on their own.
  const checking = data.assets.some(
    (a) => a.status === 'quarantined' || a.status === 'pending_upload',
  );
  useEffect(() => {
    if (!checking) return;
    const t = setInterval(() => void refresh(), 2000);
    return () => clearInterval(t);
  }, [checking, refresh]);

  useEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (preview && !d.open) d.showModal();
    if (!preview && d.open) d.close();
  }, [preview]);

  async function upload(file: File) {
    setMessage(null);
    setProgress(0);
    const r = await uploadMedia(file, 'library', setProgress);
    setProgress(null);
    if (!r.ok) {
      setMessage({ tone: 'danger', text: r.message });
      return;
    }
    setMessage({ tone: 'info', text: `${file.name} uploaded. Checking the file…` });
    await refresh();
  }

  async function remove(a: Asset) {
    const r = await deleteMediaAction(a.id);
    setConfirmDelete(null);
    setMessage(
      r.ok ? { tone: 'success', text: `${a.name} deleted.` } : { tone: 'danger', text: r.message },
    );
    await refresh();
  }

  const pct =
    data.storage.quota > 0
      ? Math.min(100, Math.round((data.storage.used / data.storage.quota) * 100))
      : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Media</h1>
          <p className="text-sm text-muted-foreground">
            Images, videos and documents for templates and conversations. Every file is checked for
            malware before it can be viewed or sent.
          </p>
        </div>
        <div className="w-full max-w-xs space-y-1">
          <p className="text-sm" id="storage-label">
            Storage: {size(data.storage.used)} of {size(data.storage.quota)}
          </p>
          <div
            role="progressbar"
            aria-labelledby="storage-label"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            className="h-2 w-full overflow-hidden rounded-full bg-surface-muted"
          >
            <div className="h-full bg-brand" style={{ width: `${pct}%` }} />
          </div>
        </div>
      </div>

      {data.canUploadLibrary && (
        <Card>
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              const f = e.dataTransfer.files[0];
              if (f) void upload(f);
            }}
            className={`rounded-xl border-2 border-dashed p-6 text-center ${dragging ? 'border-brand bg-brand-soft' : 'border-border'}`}
          >
            <p className="text-sm">Drag a file here, or</p>
            <label htmlFor="media-file" className="mt-2 inline-block">
              <span className="sr-only">Upload a file</span>
              <input
                id="media-file"
                ref={fileRef}
                type="file"
                accept={CLIENT_RULES.library.accept}
                className="text-sm"
                disabled={progress !== null}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void upload(f);
                  e.target.value = '';
                }}
              />
            </label>
            <p className="mt-2 text-xs text-muted-foreground">
              JPG or PNG images up to 5 MB, MP4 or 3GP videos up to 16 MB, PDF documents.
            </p>
            {progress !== null && (
              <div className="mx-auto mt-3 max-w-sm">
                <div
                  role="progressbar"
                  aria-label="Upload progress"
                  aria-valuenow={progress}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="h-2 w-full overflow-hidden rounded-full bg-surface-muted"
                >
                  <div className="h-full bg-brand" style={{ width: `${progress}%` }} />
                </div>
              </div>
            )}
          </div>
        </Card>
      )}

      {message && <Alert tone={message.tone}>{message.text}</Alert>}

      <div className="grid grid-cols-2 gap-3 sm:max-w-md">
        <Select
          label="Type"
          id="media-kind"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            void load(e.target.value, status);
          }}
        >
          <option value="">All types</option>
          <option value="image">Images</option>
          <option value="video">Videos</option>
          <option value="audio">Audio</option>
          <option value="document">Documents</option>
        </Select>
        <Select
          label="Status"
          id="media-status"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value);
            void load(kind, e.target.value);
          }}
        >
          <option value="">All</option>
          <option value="available">Ready</option>
          <option value="quarantined">Checking file</option>
          <option value="rejected">Rejected</option>
        </Select>
      </div>

      {data.assets.length === 0 ? (
        <p className="text-sm text-muted-foreground">No files yet.</p>
      ) : (
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {data.assets.map((a) => (
            <li
              key={a.id}
              className="space-y-2 rounded-xl border border-border bg-surface p-3"
              data-testid="media-item"
            >
              <div className="flex h-28 items-center justify-center overflow-hidden rounded-lg bg-surface-muted">
                {a.status === 'available' && a.kind === 'image' ? (
                  // eslint-disable-next-line @next/next/no-img-element -- authorized proxy, not optimizable
                  <img
                    src={`/api/media/${a.id}/content`}
                    alt=""
                    className="max-h-28 object-contain"
                  />
                ) : (
                  <span className="text-xs uppercase text-muted-foreground">{a.ext}</span>
                )}
              </div>
              <p className="truncate text-sm font-medium" title={a.name}>
                {a.name}
              </p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge tone={STATUS_TONE[a.status] ?? 'neutral'}>
                  {a.status === 'rejected' ? `Rejected: ${a.rejectReason}` : a.statusLabel}
                </Badge>
                <span>{size(a.bytes)}</span>
                <span>{CATEGORY_LABEL[a.category]}</span>
                {a.usage > 0 && (
                  <span>
                    Used by {a.usage} template{a.usage === 1 ? '' : 's'}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {a.status === 'available' && (
                  <Button size="sm" variant="secondary" onClick={() => setPreview(a)}>
                    {a.kind === 'document' ? 'Open' : 'Preview'}
                    <span className="sr-only"> {a.name}</span>
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!a.canDelete}
                  title={a.canDelete ? undefined : 'You can delete only files you uploaded'}
                  onClick={() => setConfirmDelete(a)}
                >
                  Delete<span className="sr-only"> {a.name}</span>
                </Button>
              </div>
              {confirmDelete?.id === a.id && (
                <div
                  role="group"
                  aria-label="Confirm delete"
                  className="space-y-2 rounded-lg bg-danger-soft p-2 text-sm text-danger"
                >
                  <p>
                    Delete {a.name}? This cannot be undone. Messages already sent keep their copy.
                  </p>
                  <div className="flex gap-2">
                    <Button size="sm" variant="danger" onClick={() => void remove(a)}>
                      Delete file
                    </Button>
                    <Button size="sm" variant="secondary" onClick={() => setConfirmDelete(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      <dialog
        ref={dialogRef}
        aria-label={preview ? `Preview of ${preview.name}` : 'Preview'}
        onClose={() => setPreview(null)}
        className="max-w-[min(90vw,48rem)] rounded-2xl border border-border bg-surface p-4 text-foreground backdrop:bg-black/50"
      >
        {preview && (
          <div className="space-y-3">
            <p className="font-medium">{preview.name}</p>
            {preview.kind === 'image' && (
              // eslint-disable-next-line @next/next/no-img-element -- authorized proxy
              <img
                src={`/api/media/${preview.id}/content`}
                alt={preview.name}
                className="max-h-[70vh]"
              />
            )}
            {preview.kind === 'video' && (
              // eslint-disable-next-line jsx-a11y/media-has-caption -- customer and team files carry no caption tracks
              <video src={`/api/media/${preview.id}/content`} controls className="max-h-[70vh]" />
            )}
            {preview.kind === 'audio' && (
              // eslint-disable-next-line jsx-a11y/media-has-caption -- customer and team files carry no caption tracks
              <audio src={`/api/media/${preview.id}/content`} controls />
            )}
            <div className="flex gap-2">
              <a
                href={`/api/media/${preview.id}/content?download=1`}
                className="rounded-lg border border-border px-3 py-1.5 text-xs font-semibold"
              >
                Download
              </a>
              <Button size="sm" variant="secondary" onClick={() => setPreview(null)}>
                Close
              </Button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
}
