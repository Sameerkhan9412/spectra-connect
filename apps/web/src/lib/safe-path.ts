/** 5b R2: only same-origin relative paths; rejects control characters, `//`, `/\` and schemes. */
export function isSafeRelativePath(value: string | null | undefined): boolean {
  if (!value || value.length > 512 || !value.startsWith('/')) return false;
  if (/[\u0000-\u001f\u007f\\]/.test(value) || value.startsWith('//')) return false;
  try {
    const base = 'https://app.invalid';
    return new URL(value, base).origin === base;
  } catch {
    return false;
  }
}

export function safeNext(value: string | null | undefined, fallback = '/app'): string {
  return isSafeRelativePath(value) ? value! : fallback;
}
