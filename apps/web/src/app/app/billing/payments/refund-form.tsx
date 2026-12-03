'use client';

import { useState } from 'react';
import { useGuardedAction } from '@/components/guarded-action';
import { Alert, Button, Field } from '@/components/ui';
import { inr } from '@/lib/money';
import { previewRefundAction, requestRefundAction } from '@/server/billing-actions';

/** BILL-019 request form with the wallet / GST split (NEEDS LEGAL REVIEW); needs re-auth. */
export function RefundForm({ paymentId, maxRupees }: { paymentId: string; maxRupees: string }) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState(maxRupees);
  const [preview, setPreview] = useState<{
    walletPaise: string;
    taxPaise: string;
    totalPaise: string;
  } | null>(null);
  const req = useGuardedAction(requestRefundAction);
  if (!open) {
    return (
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
        Request refund…
      </Button>
    );
  }
  return (
    <>
      <form action={req.submit} className="space-y-3 rounded-xl border border-border p-4">
        <input type="hidden" name="paymentId" value={paymentId} />
        <Field
          id={`refund-amount-${paymentId}`}
          name="amount"
          label="Amount from wallet (₹)"
          inputMode="decimal"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
            setPreview(null);
          }}
          onBlur={() =>
            void previewRefundAction(paymentId, amount).then((r) =>
              setPreview(r.ok ? r.value : null),
            )
          }
          hint={`Up to ₹${maxRupees} (unreserved balance from this payment)`}
          required
        />
        {preview && (
          <p className="text-sm">
            Refund {inr(preview.walletPaise)} + GST {inr(preview.taxPaise)} ={' '}
            {inr(preview.totalPaise)} to the original payment method.{' '}
            <span className="text-muted-foreground">(Pending tax review.)</span>
          </p>
        )}
        <Field
          id={`refund-reason-${paymentId}`}
          name="reason"
          label="Reason"
          required
          minLength={3}
          maxLength={500}
        />
        <div className="flex gap-2">
          <Button type="submit" disabled={req.pending}>
            {req.pending ? 'Sending…' : 'Request refund'}
          </Button>
          <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
            Cancel
          </Button>
        </div>
        {req.result && (
          <Alert tone={req.result.ok ? 'success' : 'danger'}>{req.result.message}</Alert>
        )}
      </form>
      {/* Outside the form: the re-auth dialog has its own form (no nested forms). */}
      {req.dialog}
    </>
  );
}
