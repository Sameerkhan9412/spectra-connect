'use client';

import { taxOnCredit } from '@spectra/billing-math';
import { useState } from 'react';
import { Alert, Button, Field } from '@/components/ui';
import { inr } from '@/lib/money';
import { startRechargeAction, type StartedPayment } from '@/server/billing-actions';
import { CheckoutFlow } from '../checkout-flow';

const QUICK = ['500', '1000', '5000'];

function toPaise(v: string): bigint | null {
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(v.replace(/[,\s₹]/g, ''));
  return m ? BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0') : null;
}

export function RechargeForm({
  minRupees,
  maxRupees,
  gstRateBps,
  brandName,
}: {
  minRupees: string;
  maxRupees: string;
  gstRateBps: number;
  brandName: string;
}) {
  const [amount, setAmount] = useState(minRupees);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<StartedPayment | null>(null);
  const credit = toPaise(amount);
  // Display estimate only; the server computes the payable amount and the order shows it.
  const tax = credit !== null ? taxOnCredit(credit, gstRateBps) : null;

  if (started) {
    return (
      <div className="space-y-4">
        <CheckoutFlow started={started} purpose="recharge" brandName={brandName} />
        <Button
          variant="secondary"
          onClick={() => {
            setStarted(null);
            setKey(crypto.randomUUID());
          }}
        >
          Start a new recharge
        </Button>
      </div>
    );
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        setPending(true);
        setError(null);
        void startRechargeAction(amount, key).then((r) => {
          setPending(false);
          if (r.ok) setStarted(r.value);
          else setError(r.message);
        });
      }}
    >
      <Field
        id="amount"
        name="amount"
        label="Amount (₹)"
        inputMode="decimal"
        value={amount}
        onChange={(e) => setAmount(e.target.value)}
        hint={`Minimum ₹${minRupees}, maximum ₹${Number(maxRupees).toLocaleString('en-IN')}`}
        required
      />
      <div className="flex flex-wrap gap-2" role="group" aria-label="Quick amounts">
        {QUICK.map((q) => (
          <Button key={q} type="button" variant="secondary" size="sm" onClick={() => setAmount(q)}>
            ₹{Number(q).toLocaleString('en-IN')}
          </Button>
        ))}
      </div>
      {credit !== null && tax !== null && (
        <dl className="grid grid-cols-[1fr_auto] gap-y-1 rounded-lg bg-surface-muted p-3 text-sm">
          <dt>Credit</dt>
          <dd className="text-right tabular-nums">{inr(credit)}</dd>
          <dt>GST ({gstRateBps / 100}%, provisional — pending tax review)</dt>
          <dd className="text-right tabular-nums">{inr(tax)}</dd>
          <dt className="font-semibold">Total payable</dt>
          <dd className="text-right font-semibold tabular-nums">{inr(credit + tax)}</dd>
        </dl>
      )}
      {error && <Alert tone="danger">{error}</Alert>}
      <Button type="submit" disabled={pending || credit === null}>
        {pending ? 'Preparing…' : 'Continue to payment'}
      </Button>
    </form>
  );
}
