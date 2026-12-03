'use client';

import { useState } from 'react';
import { Alert, Button, Field } from '@/components/ui';
import { createCampaignAction } from '@/server/campaign-actions';

export function NewCampaignForm() {
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        setPending(true);
        void createCampaignAction(name).then((r) => {
          // On success the action redirects to the campaign editor.
          setPending(false);
          if (r && !r.ok) setError(r.message);
        });
      }}
    >
      <div className="min-w-60 flex-1">
        <Field
          id="campaign-name"
          label="New campaign name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          maxLength={120}
        />
      </div>
      <Button type="submit" disabled={pending}>
        {pending ? 'Creating…' : 'Create campaign'}
      </Button>
      {error && <Alert tone="danger">{error}</Alert>}
    </form>
  );
}
