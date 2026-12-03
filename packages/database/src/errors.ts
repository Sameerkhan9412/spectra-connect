/** MongoDB duplicate-key error (unique index violation, code 11000). Used for idempotency. */
export function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;
}

export function hasErrorLabel(err: unknown, label: string): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const fn = (err as { hasErrorLabel?: (l: string) => boolean }).hasErrorLabel;
  if (typeof fn === 'function') return fn.call(err, label);
  const labels = (err as { errorLabels?: unknown }).errorLabels;
  return Array.isArray(labels) && labels.includes(label);
}
