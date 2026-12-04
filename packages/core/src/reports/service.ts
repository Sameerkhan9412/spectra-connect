import { trusted } from '@spectra/database';
import { AppError } from '@spectra/shared-types';
import { Types } from 'mongoose';
import { z } from 'zod';
import { recordAudit } from '../audit';
import { assertCan } from '../authz/policy';
import { balancesOf, big } from '../billing/wallet';
import type { CampaignDeps } from '../campaigns/deps';
import type { CampaignRecipientDoc } from '../campaigns/models';
import { currentContext, type RequestContext } from '../context';

/**
 * Tenant reports (REPORT-001…005) from authoritative records: message statuses and settlement
 * snapshots, the wallet, campaigns. Days follow the organization's timezone (REPORT-004);
 * pending and unknown outcomes are reported separately and never counted as delivered (REPORT-005).
 */

const periodInput = z.strictObject({
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
});

function parsePeriod(input: unknown) {
  const r = periodInput.safeParse(input);
  if (!r.success) throw new AppError('VALIDATION_FAILED', 'Choose 7, 30 or 90 days'); // 5i-S16
  return r.data;
}

/** Status buckets shown to users. */
const BUCKET: Record<string, string> = {
  queued: 'pending',
  submitted: 'pending',
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed',
  unknown: 'unknown',
  failed_unreconciled: 'unknown',
};

async function orgTimezone(deps: CampaignDeps, org: Types.ObjectId) {
  const o = await deps.core.Organization.findById(org, { timezone: 1 }).lean();
  return o?.timezone ?? 'Asia/Kolkata';
}

function since(deps: CampaignDeps, days: number) {
  return new Date(deps.now().getTime() - days * 24 * 3600_000);
}

const sumLong = (v: unknown) => big(v ?? 0n);

/** REPORT-001: overview for a period. Support agents see message counts only (⚙ inbox metrics). */
export async function overviewReport(deps: CampaignDeps, input: unknown = {}) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'reports.view', {
    constraints: { inbox_metrics_only: () => true },
  });
  const d = parsePeriod(input);
  const org = tenant.organizationId;
  const metricsOnly = tenant.role === 'support_agent';
  const rows = await deps.campaigns.Message.aggregate<{ _id: string; n: number; spend: unknown }>([
    {
      $match: {
        organizationId: org,
        direction: 'out',
        // 5i-S08: support agents see conversation messages only (no campaign metrics).
        ...(metricsOnly ? { 'origin.kind': trusted({ $in: ['inbox', 'single'] }) } : {}),
        createdAt: trusted({ $gte: since(deps, d.days) }),
      },
    },
    {
      $group: {
        _id: '$status',
        n: { $sum: 1 },
        spend: {
          $sum: {
            $cond: [
              { $eq: ['$billing.settlementState', 'settled'] },
              { $ifNull: ['$billing.chargedPaise', 0] },
              0,
            ],
          },
        },
      },
    },
  ]);
  const counts: Record<string, number> = {
    pending: 0,
    sent: 0,
    delivered: 0,
    read: 0,
    failed: 0,
    unknown: 0,
  };
  let spend = 0n;
  for (const r of rows) {
    const b = BUCKET[r._id] ?? 'unknown';
    counts[b] = (counts[b] ?? 0) + r.n;
    spend += sumLong(r.spend);
  }
  const received = await deps.campaigns.Message.countDocuments({
    organizationId: org,
    direction: 'in',
    createdAt: trusted({ $gte: since(deps, d.days) }) as unknown as Date,
  });
  const activeCampaigns = await deps.campaigns.Campaign.countDocuments({
    organizationId: org,
    status: trusted({
      $in: ['launching', 'running', 'scheduled', 'paused'],
    }) as unknown as 'running',
  });
  const wallet = metricsOnly
    ? null
    : await deps.billing.billing.Wallet.findOne({ organizationId: org }).lean();
  const b = wallet ? balancesOf(wallet) : null;
  return {
    days: d.days,
    timezone: await orgTimezone(deps, org),
    sent: Object.values(counts).reduce((a, n) => a + n, 0),
    counts,
    received,
    activeCampaigns: metricsOnly ? null : activeCampaigns,
    money: metricsOnly
      ? null
      : {
          spendPaise: spend.toString(),
          availablePaise: (b?.available ?? 0n).toString(),
          reservedPaise: (b?.reserved ?? 0n).toString(),
          outstandingPaise: (b?.outstanding ?? 0n).toString(),
        },
  };
}

/** REPORT-003: usage and spend by day (org timezone) and category, settled vs still reserved. */
export async function usageReport(deps: CampaignDeps, input: unknown = {}) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'reports.view', {
    constraints: { inbox_metrics_only: () => true },
  });
  if (tenant.role === 'support_agent')
    throw new AppError('FORBIDDEN', 'You do not have permission to do this');
  const d = parsePeriod(input);
  const org = tenant.organizationId;
  const timezone = await orgTimezone(deps, org);
  const rows = await deps.campaigns.Message.aggregate<{
    _id: { day: string; category: string };
    messages: number;
    settled: unknown;
    reserved: unknown;
    released: number;
  }>([
    {
      $match: {
        organizationId: org,
        direction: 'out',
        'billing.category': trusted({ $exists: true }),
        createdAt: trusted({ $gte: since(deps, d.days) }),
      },
    },
    {
      $group: {
        _id: {
          day: { $dateToString: { date: '$createdAt', format: '%d-%m-%Y', timezone } },
          category: '$billing.category',
        },
        messages: { $sum: 1 },
        settled: {
          $sum: {
            $cond: [
              { $eq: ['$billing.settlementState', 'settled'] },
              { $ifNull: ['$billing.chargedPaise', 0] },
              0,
            ],
          },
        },
        reserved: {
          $sum: {
            $cond: [
              { $in: ['$billing.settlementState', ['none', 'pending']] },
              '$billing.pricePaise',
              0,
            ],
          },
        },
        released: { $sum: { $cond: [{ $eq: ['$billing.settlementState', 'released'] }, 1, 0] } },
      },
    },
  ]);
  const sortKey = (day: string) => day.split('-').reverse().join('');
  const out = rows
    .map((r) => ({
      day: r._id.day,
      category: r._id.category,
      messages: r.messages,
      settledPaise: sumLong(r.settled).toString(),
      reservedPaise: sumLong(r.reserved).toString(),
      released: r.released,
    }))
    .sort(
      (a, b) =>
        sortKey(b.day).localeCompare(sortKey(a.day)) || a.category.localeCompare(b.category),
    );
  const total = out.reduce(
    (t, r) => ({
      messages: t.messages + r.messages,
      settled: t.settled + BigInt(r.settledPaise),
      reserved: t.reserved + BigInt(r.reservedPaise),
    }),
    { messages: 0, settled: 0n, reserved: 0n },
  );
  return {
    days: d.days,
    timezone,
    rows: out,
    total: {
      messages: total.messages,
      settledPaise: total.settled.toString(),
      reservedPaise: total.reserved.toString(),
    },
  };
}

// ---------------------------------------------------------------- CSV export (REPORT-002)

/** CSV cell, safe against formula injection (OWASP): risky leading characters are neutralised. */
export function csvCell(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? '' : String(v);
  // 5i-S09: the first visible character decides (leading spaces and control characters are
  // skipped); full-width variants count too, and a leading control character is neutralised.
  let i = 0;
  while (i < s.length && (s.charCodeAt(i) <= 0x20 || /\s/.test(s.charAt(i)))) i++;
  if (RISKY_LEAD.includes(s.charAt(i)) || (s.length > 0 && s.charCodeAt(0) < 0x20)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Characters that make spreadsheet apps treat a cell as a formula (ASCII and full-width). */
const RISKY_LEAD = [
  '=',
  '+',
  '-',
  '@',
  '|',
  ...String.fromCharCode(0xff1d, 0xff0b, 0xff0d, 0xff20),
];

function fmt(d: Date | undefined, timezone: string) {
  if (!d) return '';
  const p = new Intl.DateTimeFormat('en-IN', {
    timeZone: timezone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  return `${g('day')}-${g('month')}-${g('year')} ${g('hour')}:${g('minute')}`;
}

/** Lets spreadsheet apps detect UTF-8 (names in Indian scripts). */
const UTF8_BOM = String.fromCharCode(0xfeff);

/** 5i-S11: never more than the last 4 digits (plus a country prefix on long numbers). */
const maskPhone = (p: string) =>
  p.length >= 11
    ? `${p.slice(0, 3)}${'•'.repeat(p.length - 7)}${p.slice(-4)}`
    : `${'•'.repeat(Math.max(0, p.length - 4))}${p.slice(-4)}`;
const rupees = (paise: bigint) => {
  const r = paise / 100n;
  const f = (paise % 100n).toString().padStart(2, '0');
  return `${new Intl.NumberFormat('en-IN').format(r)}.${f}`;
};

/**
 * Campaign report rows for the CSV export (permissioned, tenant-scoped, audited). Phone numbers
 * are masked: the full list is a contacts export, which has its own permission.
 */
/**
 * REPORT-002 campaign CSV, streamed (6a): permission checks, the campaign lookup and the audit
 * entry happen before the first byte; rows are then read with a cursor in batches of 500, so
 * memory stays flat for large campaigns (capped at 100,000 rows). The caller must pull the
 * chunks inside the same request context.
 */
export async function campaignExportStream(deps: CampaignDeps, campaignId: string) {
  const ctx = currentContext();
  const { tenant } = assertCan(ctx, 'reports.export', {
    constraints: { spend_reports_only: () => false },
  });
  assertCan(ctx, 'campaigns.view');
  if (!Types.ObjectId.isValid(campaignId)) throw new AppError('NOT_FOUND', 'Campaign not found');
  const org = tenant.organizationId;
  const c = await deps.campaigns.Campaign.findOne({
    _id: new Types.ObjectId(campaignId),
    organizationId: org,
  }).lean();
  if (!c) throw new AppError('NOT_FOUND', 'Campaign not found');
  const timezone = await orgTimezone(deps, org);
  const filter = {
    organizationId: org,
    campaignId: c._id,
    ...(c.committedAttemptId ? { launchAttemptId: c.committedAttemptId } : {}),
  };
  const total = Math.min(
    await deps.campaigns.CampaignRecipient.countDocuments(filter),
    EXPORT_MAX_ROWS,
  );
  await recordAuditOutsideTxn(deps, ctx!, {
    action: 'report.exported',
    target: { kind: 'campaign', id: c._id.toString() },
    // 6a-B06: rows planned at the start; the route logs how many were actually streamed.
    diff: { rowsPlanned: total },
  });
  const header = [
    'Recipient',
    'Phone',
    'Recipient state',
    'Message status',
    'Excluded because',
    'Error',
    'Charged (INR)',
    'Sent',
    'Delivered',
  ]
    .map(csvCell)
    .join(',');
  async function renderBatch(batch: CampaignRecipientDoc[]): Promise<string> {
    const out: string[] = [];
    const msgIds = batch.flatMap((r) => (r.messageId ? [r.messageId] : []));
    const contactIds = batch.map((r) => r.contactId);
    const msgs = new Map(
      (
        await deps.campaigns.Message.find({
          organizationId: org,
          _id: trusted({ $in: msgIds }) as unknown as Types.ObjectId,
        }).lean()
      ).map((m) => [m._id.toString(), m]),
    );
    const names = new Map(
      (
        await deps.contacts.contacts.Contact.find(
          { organizationId: org, _id: trusted({ $in: contactIds }) },
          { name: 1 },
        ).lean()
      ).map((ct) => [ct._id.toString(), ct.name ?? '']),
    );
    for (const r of batch) {
      const m = r.messageId ? msgs.get(r.messageId.toString()) : undefined;
      const at = (s: string) => m?.statusHistory.find((h) => h.status === s)?.at;
      const status = m ? (BUCKET[m.status] ?? m.status) : '';
      out.push(
        [
          names.get(r.contactId.toString()) ?? '',
          maskPhone(r.recipient.phoneE164),
          r.state,
          status,
          r.exclusionReason ?? '',
          m?.error?.code ?? '',
          m?.billing?.settlementState === 'settled'
            ? rupees(big(m.billing.chargedPaise ?? 0n))
            : '0.00',
          fmt(at('sent') ?? at('submitted'), timezone),
          fmt(at('delivered'), timezone),
        ]
          .map(csvCell)
          .join(','),
      );
    }
    return out.map((l) => `${l}\r\n`).join('');
  }
  async function* chunks(): AsyncGenerator<string> {
    yield `${UTF8_BOM}${header}\r\n`;
    const cursor = deps.campaigns.CampaignRecipient.find(filter)
      .sort({ _id: 1 })
      .limit(EXPORT_MAX_ROWS)
      .lean()
      .cursor({ batchSize: 500 });
    let batch: CampaignRecipientDoc[] = [];
    for await (const r of cursor) {
      batch.push(r);
      if (batch.length === 500) {
        yield await renderBatch(batch);
        batch = [];
      }
    }
    if (batch.length > 0) yield await renderBatch(batch);
  }
  const safeName = c.name.replace(/[^\w-]+/g, '_').slice(0, 60) || 'campaign';
  return { filename: `${safeName}-report.csv`, rows: total, chunks: chunks() };
}

/** Whole CSV in memory (tests and small exports). */
export async function campaignExport(deps: CampaignDeps, campaignId: string) {
  const s = await campaignExportStream(deps, campaignId);
  let csv = '';
  for await (const part of s.chunks) csv += part;
  return { filename: s.filename, csv };
}

/** Largest campaign export (REPORT-002, rate-limited per user). */
export const EXPORT_MAX_ROWS = 100_000;

async function recordAuditOutsideTxn(
  deps: CampaignDeps,
  ctx: RequestContext,
  event: { action: string; target: { kind: string; id: string }; diff?: Record<string, unknown> },
) {
  const session = await deps.conn.startSession();
  try {
    await session.withTransaction(() => recordAudit(deps.core, ctx, event, session, deps.now()));
  } finally {
    await session.endSession();
  }
}
