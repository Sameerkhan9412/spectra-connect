import type { TemplateDefinition } from '@spectra/whatsapp';

/** Fills {{n}} with the sample values (missing ones stay visible as {{n}}). */
export function fillVariables(text: string, examples: string[] | undefined): string {
  return text.replace(/\{\{(\d{1,2})\}\}/g, (m, n: string) => examples?.[Number(n) - 1] || m);
}

/**
 * TPL-002: a WhatsApp-style preview with sample values, plus a plain-text alternative for
 * screen readers. Content is rendered as text (React escaping), never as HTML.
 */
export function TemplatePreview({ def }: { def: Partial<TemplateDefinition> }) {
  const header =
    def.header?.type === 'text' ? def.header.text : def.header ? `[${def.header.type}]` : '';
  const body = fillVariables(def.body ?? '', def.examples);
  const buttons = def.buttons ?? [];
  const alt = [
    header && `Header: ${header}`,
    `Message: ${body || '(empty)'}`,
    def.footer && `Footer: ${def.footer}`,
    buttons.length ? `Buttons: ${buttons.map((b) => b.text).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('. ');
  return (
    <figure className="chat-canvas rounded-xl p-4">
      <figcaption className="sr-only">Preview. {alt}</figcaption>
      <div aria-hidden="true" className="bubble bubble-in max-w-xs">
        {header && <p className="mb-1 font-semibold">{header}</p>}
        <p className="whitespace-pre-wrap break-words">{body || 'Your message appears here.'}</p>
        {def.footer && <p className="mt-1 text-xs text-bubble-meta">{def.footer}</p>}
        <div className="bubble-meta">12:00</div>
      </div>
      {buttons.length > 0 && (
        <div aria-hidden="true" className="mt-1 flex max-w-xs flex-col gap-1">
          {buttons.map((b, i) => (
            <span
              key={`${b.type}-${i}`}
              className="rounded-lg bg-bubble-in px-3 py-2 text-center text-sm font-medium text-brand"
            >
              {b.text}
            </span>
          ))}
        </div>
      )}
    </figure>
  );
}
