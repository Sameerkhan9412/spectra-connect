import { formatINR, paise } from '@spectra/billing-math';

/** Formats a paise string from the server as ₹x,xx,xxx.xx (NFR-019). Display only. */
export const inr = (p: string | bigint) => formatINR(paise(typeof p === 'bigint' ? p : BigInt(p)));

/** GST rate in basis points as a percentage label: 1800 → "18%". */
export const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
