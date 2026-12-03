import { DoubleTickIcon } from './icons';

/**
 * Decorative product preview: a conversation in the shared inbox. Synthetic data only.
 * The visual is hidden from assistive technology and summarised in text instead.
 */
export function ChatPreview() {
  return (
    <figure className="w-full max-w-sm overflow-hidden rounded-2xl border border-border bg-surface shadow-xl">
      <figcaption className="sr-only">
        Example conversation: a customer asks about an order and the business replies with a
        delivery update and a tracking button.
      </figcaption>
      <div aria-hidden="true">
        <div className="flex items-center gap-3 bg-header px-4 py-3 text-header-foreground">
          <div className="grid size-9 place-items-center rounded-full bg-brand-soft text-sm font-semibold text-brand-soft-foreground">
            AV
          </div>
          <div className="leading-tight">
            <p className="text-sm font-semibold">Asha Verma</p>
            <p className="text-xs text-header-muted">Window open · 23 h left</p>
          </div>
        </div>
        <div className="chat-canvas flex min-h-72 flex-col gap-2 px-3 py-4">
          <span className="mx-auto rounded-md bg-surface px-2 py-0.5 text-[11px] text-muted-foreground shadow-sm">
            Today
          </span>
          <div className="bubble bubble-in">
            Hi! Has my order #4512 shipped yet?
            <div className="bubble-meta">10:02</div>
          </div>
          <div className="bubble bubble-out">
            Yes, it left our warehouse this morning and arrives tomorrow.
            <div className="bubble-meta">
              10:04 <DoubleTickIcon className="text-info" />
            </div>
          </div>
          <div className="bubble bubble-out !p-0">
            <div className="px-3 pt-2 text-sm">
              <p className="font-semibold">Order shipped</p>
              <p>Order #4512 is on its way. Track it any time.</p>
            </div>
            <div className="bubble-meta px-3 pb-1.5">10:04</div>
            <div className="border-t border-black/10 py-2 text-center text-sm font-medium text-brand">
              Track order
            </div>
          </div>
        </div>
      </div>
    </figure>
  );
}
