'use client';

import { useState } from 'react';
import { Alert, Button } from '@/components/ui';
import { TemplatePicker } from '../../inbox/inbox-client';

/** MSG-009: send one approved template to this contact (templates filtered per §4.1). */
export function SendTemplateCard({ contactId }: { contactId: string }) {
  const [open, setOpen] = useState(false);
  const [sent, setSent] = useState(false);
  return (
    <div className="mt-3 space-y-3">
      {sent && <Alert tone="success">Template queued. Follow it in the inbox.</Alert>}
      {open ? (
        <TemplatePicker
          contactId={contactId}
          onClose={() => setOpen(false)}
          onSent={() => {
            setOpen(false);
            setSent(true);
          }}
        />
      ) : (
        <Button variant="secondary" onClick={() => setOpen(true)}>
          Send template…
        </Button>
      )}
    </div>
  );
}
