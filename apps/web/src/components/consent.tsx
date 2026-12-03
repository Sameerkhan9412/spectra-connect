import { Badge } from './ui';

export type ConsentMap = Record<
  'marketing' | 'utility' | 'authentication',
  'opted_in' | 'opted_out' | 'unknown'
>;

const SCOPE_LABEL = { marketing: 'Marketing', utility: 'Utility', authentication: 'Auth' } as const;
const STATUS = {
  opted_in: { tone: 'success', label: 'opted in' },
  opted_out: { tone: 'danger', label: 'opted out' },
  unknown: { tone: 'neutral', label: 'unknown' },
} as const;

/** Per-scope consent badges (UX_SPEC §5.5); text, not colour alone, carries the meaning. */
export function ConsentBadges({
  consent,
  compact = false,
}: {
  consent: ConsentMap;
  compact?: boolean;
}) {
  return (
    <span className="flex flex-wrap gap-1">
      {(Object.keys(SCOPE_LABEL) as (keyof ConsentMap)[]).map((scope) => {
        const s = STATUS[consent[scope]];
        return (
          <Badge key={scope} tone={s.tone}>
            {SCOPE_LABEL[scope]}
            {compact
              ? `: ${s.label === 'opted in' ? 'in' : s.label === 'opted out' ? 'out' : '?'}`
              : `: ${s.label}`}
          </Badge>
        );
      })}
    </span>
  );
}
