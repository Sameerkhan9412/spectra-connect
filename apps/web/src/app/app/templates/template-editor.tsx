'use client';

import type { TemplateDefinition } from '@spectra/whatsapp';
import { useActionState, useEffect, useMemo, useState } from 'react';
import { TemplatePreview } from '@/components/template-preview';
import { Alert, Button, Card, Field, Select } from '@/components/ui';
import { listMediaAction } from '@/server/media-actions';
import { saveTemplateAction } from '@/server/whatsapp-actions';

type Btn = { type: '' | 'quick_reply' | 'url' | 'phone'; text: string; value: string };

function variableCount(body: string): number {
  const nums = [...body.matchAll(/\{\{(\d{1,2})\}\}/g)].map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : 0;
}

/** TPL-001/002: editor with live preview. The server re-validates everything. */
export function TemplateEditor({
  templateId,
  initial,
  limits,
}: {
  templateId?: string;
  initial?: TemplateDefinition;
  limits: { bodyMax: number; headerTextMax: number; footerMax: number; buttonTextMax: number };
}) {
  const [state, action, pending] = useActionState(saveTemplateAction, null);
  const [category, setCategory] = useState<string>(initial?.category ?? 'utility');
  const [headerType, setHeaderType] = useState<'' | 'text' | 'image' | 'video' | 'document'>(
    initial?.header?.type ?? '',
  );
  const [headerText, setHeaderText] = useState(
    initial?.header?.type === 'text' ? initial.header.text : '',
  );
  // TPL-005 (5h): header media comes from the media library (ready files of that kind only).
  const [headerMediaRef, setHeaderMediaRef] = useState(
    initial?.header && initial.header.type !== 'text' ? (initial.header.mediaRef ?? '') : '',
  );
  const [mediaOptions, setMediaOptions] = useState<{ id: string; name: string }[] | null>(null);
  useEffect(() => {
    if (headerType !== 'image' && headerType !== 'video' && headerType !== 'document') return;
    let cancelled = false;
    void listMediaAction({ category: 'library', kind: headerType, status: 'available' }).then(
      (r) => {
        if (!cancelled)
          setMediaOptions(r.ok ? r.value.assets.map((a) => ({ id: a.id, name: a.name })) : []);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [headerType]);
  const [body, setBody] = useState(initial?.body ?? '');
  const [footer, setFooter] = useState(initial?.footer ?? '');
  const [examples, setExamples] = useState<string[]>(initial?.examples ?? []);
  const [buttons, setButtons] = useState<Btn[]>(() => {
    const b: Btn[] = (initial?.buttons ?? []).map((x) => ({
      type: x.type,
      text: x.text,
      value: x.type === 'url' ? x.url : x.type === 'phone' ? x.phone : '',
    }));
    while (b.length < 3) b.push({ type: '', text: '', value: '' });
    return b;
  });
  const vars = variableCount(body);
  const def = useMemo<Partial<TemplateDefinition>>(
    () => ({
      ...(headerType === 'text' && headerText
        ? { header: { type: 'text' as const, text: headerText } }
        : headerType === 'image' || headerType === 'video' || headerType === 'document'
          ? { header: { type: headerType } }
          : {}),
      body,
      ...(footer ? { footer } : {}),
      examples: examples.slice(0, vars),
      buttons: buttons
        .filter((b) => b.type && b.text)
        .map((b) =>
          b.type === 'url'
            ? { type: 'url' as const, text: b.text, url: b.value }
            : b.type === 'phone'
              ? { type: 'phone' as const, text: b.text, phone: b.value }
              : { type: 'quick_reply' as const, text: b.text },
        ),
    }),
    [headerType, headerText, body, footer, examples, vars, buttons],
  );

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
      <Card>
        <form action={action} className="space-y-5">
          {state && !state.ok && <Alert tone="danger">{state.message}</Alert>}
          {templateId && <input type="hidden" name="templateId" value={templateId} />}
          <div className="grid gap-3 sm:grid-cols-3">
            <Field
              id="name"
              name="name"
              label="Name"
              required
              defaultValue={initial?.name}
              readOnly={Boolean(templateId)}
              pattern="[a-z0-9_]+"
              hint="Lowercase letters, numbers and _"
            />
            <Field
              id="language"
              name="language"
              label="Language code"
              required
              defaultValue={initial?.language ?? 'en'}
              readOnly={Boolean(templateId)}
            />
            <Select
              id="category"
              name="category"
              label="Category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              <option value="utility">Utility (orders, accounts)</option>
              <option value="marketing">Marketing (offers, news)</option>
              <option value="authentication">Authentication (codes)</option>
            </Select>
          </div>
          <Select
            id="headerType"
            name="headerType"
            label="Header (optional)"
            value={headerType}
            onChange={(e) => {
              setHeaderType(e.target.value as typeof headerType);
              setMediaOptions(null);
              setHeaderMediaRef('');
            }}
          >
            <option value="">No header</option>
            <option value="text">Text</option>
            <option value="image">Image</option>
            <option value="video">Video</option>
            <option value="document">Document</option>
          </Select>
          {headerType === 'text' && (
            <Field
              id="headerText"
              name="headerText"
              label="Header text"
              maxLength={limits.headerTextMax}
              value={headerText}
              onChange={(e) => setHeaderText(e.target.value)}
            />
          )}
          {(headerType === 'image' || headerType === 'video' || headerType === 'document') && (
            <div className="space-y-1">
              <Select
                id="headerMediaRef"
                name="headerMediaRef"
                label={`Header ${headerType} from the media library`}
                value={headerMediaRef}
                onChange={(e) => setHeaderMediaRef(e.target.value)}
              >
                <option value="">{mediaOptions === null ? 'Loading…' : 'Choose a file'}</option>
                {mediaOptions?.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </Select>
              {mediaOptions?.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  No ready {headerType} files yet. Upload one in{' '}
                  <a href="/app/media" className="text-brand underline">
                    Media
                  </a>
                  .
                </p>
              )}
            </div>
          )}
          <div className="space-y-1.5">
            <label htmlFor="body" className="block text-sm font-medium">
              Message <span className="text-muted-foreground">(required)</span>
            </label>
            <textarea
              id="body"
              name="body"
              required
              rows={5}
              maxLength={limits.bodyMax}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              aria-describedby="body-hint"
              className="w-full rounded-lg border border-border bg-surface px-3 py-2.5 text-base md:text-sm"
            />
            <p id="body-hint" className="text-xs text-muted-foreground">
              Use {'{{1}}'}, {'{{2}}'}… for personal details. {body.length}/{limits.bodyMax}
            </p>
          </div>
          {vars > 0 && (
            <fieldset className="space-y-2 rounded-xl border border-border p-4">
              <legend className="px-1 text-sm font-semibold">
                Sample values (sent for review)
              </legend>
              {Array.from({ length: vars }, (_, i) => (
                <Field
                  key={i}
                  id={`example-${i + 1}`}
                  name="examples"
                  label={`Sample for {{${i + 1}}}`}
                  required
                  value={examples[i] ?? ''}
                  onChange={(e) => {
                    const next = [...examples];
                    next[i] = e.target.value;
                    setExamples(next);
                  }}
                />
              ))}
            </fieldset>
          )}
          <Field
            id="footer"
            name="footer"
            label="Footer (optional)"
            maxLength={limits.footerMax}
            value={footer}
            onChange={(e) => setFooter(e.target.value)}
          />
          <fieldset className="space-y-3 rounded-xl border border-border p-4">
            <legend className="px-1 text-sm font-semibold">Buttons (optional)</legend>
            {buttons.map((b, i) => (
              <div key={i} className="grid gap-2 sm:grid-cols-[160px_1fr_1fr]">
                <Select
                  id={`button${i}Type`}
                  name={`button${i}Type`}
                  label={`Button ${i + 1} type`}
                  value={b.type}
                  onChange={(e) => {
                    const next = [...buttons];
                    next[i] = { ...b, type: e.target.value as Btn['type'] };
                    setButtons(next);
                  }}
                >
                  <option value="">None</option>
                  <option value="quick_reply">Quick reply</option>
                  <option value="url">Link</option>
                  <option value="phone">Call</option>
                </Select>
                <Field
                  id={`button${i}Text`}
                  name={`button${i}Text`}
                  label="Button text"
                  maxLength={limits.buttonTextMax}
                  value={b.text}
                  disabled={!b.type}
                  onChange={(e) => {
                    const next = [...buttons];
                    next[i] = { ...b, text: e.target.value };
                    setButtons(next);
                  }}
                />
                <Field
                  id={`button${i}Value`}
                  name={`button${i}Value`}
                  label={b.type === 'phone' ? 'Phone (+country code)' : 'Link (https://)'}
                  value={b.value}
                  disabled={b.type !== 'url' && b.type !== 'phone'}
                  onChange={(e) => {
                    const next = [...buttons];
                    next[i] = { ...b, value: e.target.value };
                    setButtons(next);
                  }}
                />
              </div>
            ))}
          </fieldset>
          {category === 'marketing' && (
            <p className="rounded-lg bg-warning-soft px-3 py-2 text-xs text-warning">
              Marketing templates can only be sent to contacts who opted in to marketing.
            </p>
          )}
          <Button type="submit" disabled={pending}>
            {pending ? 'Saving…' : 'Save draft'}
          </Button>
        </form>
      </Card>
      <div className="space-y-2">
        <h2 className="text-sm font-semibold">Preview</h2>
        <TemplatePreview def={def} />
      </div>
    </div>
  );
}
