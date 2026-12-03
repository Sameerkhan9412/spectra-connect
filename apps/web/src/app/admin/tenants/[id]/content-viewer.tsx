'use client';

import { useState } from 'react';
import { Alert, Button } from '@/components/ui';
import { tenantContentAction, type ContentRows } from '@/server/admin-actions';

/** Reads tenant content only under an active grant (the server refuses otherwise). */
export function ContentViewer({ organizationId }: { organizationId: string }) {
  const [data, setData] = useState<{ scope: string; rows: ContentRows['rows'] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function load(scope: 'messages' | 'contacts') {
    setError(null);
    const r = await tenantContentAction(organizationId, scope);
    if (r.ok) setData({ scope, rows: r.value.rows });
    else {
      setData(null);
      setError(r.message);
    }
  }
  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <Button size="sm" variant="secondary" onClick={() => void load('messages')}>
          View recent messages
        </Button>
        <Button size="sm" variant="secondary" onClick={() => void load('contacts')}>
          View contacts
        </Button>
      </div>
      {error && <Alert tone="warning">{error}</Alert>}
      {data && (
        <ul
          className="max-h-72 space-y-1 overflow-y-auto text-sm"
          aria-label={`Tenant ${data.scope}`}
        >
          {data.rows.map((r) => (
            <li key={r.id} className="border-t border-border pt-1">
              {'body' in r
                ? `${r.direction === 'in' ? '←' : '→'} ${r.body || `[${r.type}]`} (${r.status})`
                : `${r.name || 'No name'} · ${r.phone}`}
            </li>
          ))}
          {data.rows.length === 0 && <li className="text-muted-foreground">Nothing to show.</li>}
        </ul>
      )}
    </div>
  );
}
