# Phase 6a Evaluations: Email Provider Shortlist and Malware Scanner

| Field | Value |
|---|---|
| Date | 03-12-2026 |
| Related | ADR-007 (email), ADR-008 (scanner), D-057, D-060 |
| Status | Research only. No account was created and nothing was purchased. **Outcome:** Resend chosen (D-067); AWS products excluded (D-068) |

Prices and limits come from the vendors' public pages, retrieved on 03-12-2026. They change often, so re-check each item marked [VERIFY] before choosing.

## 1. Transactional email provider (Phase 6f)

**What we need:**
- Account email only: verification, password reset, invitations, security notices and billing notices. No marketing email (NOTIF-001).
- An HTTPS API that accepts an idempotency key where possible.
- SPF, DKIM and DMARC on a domain the client owns.
- Bounce and complaint signals, needed before production.
- Expected development volume is tiny. Production volume is unknown (PLACEHOLDER).

| Provider | Free allowance (development) | Cheapest paid | Notes | Source |
|---|---|---|---|---|
| **Amazon SES** | No permanent free tier. New AWS accounts get Free Tier credits (up to $200, plan available 6 months) [VERIFY]. **Sandbox:** sends only to verified addresses, at most 200 messages per 24 h and 1 per second | $0.10 per 1,000 outbound emails (à la carte) | Lowest unit price at scale. Production access needs an AWS review (initial response within 96 h). Requires an AWS account and billing setup. India region available [VERIFY] | aws.amazon.com/ses/pricing; docs.aws.amazon.com/ses/latest/dg/request-production-access.html |
| **Resend** | 3,000 emails/month, **100/day**, 3 domains, 30-day data retention | Pro $20/month for 50,000 emails ($0.90 per 1,000 extra) | Simple HTTPS API with idempotency keys [VERIFY header name]. Good developer experience. The daily cap is enough for development | resend.com/pricing |
| **Postmark** | 100 emails/month (testing only, no overage) | Basic $15/month for 10,000 emails ($1.80 per 1,000 extra) | Strong transactional deliverability reputation. The free allowance is very small | postmarkapp.com/pricing |
| **Brevo** | 300 emails/day on the free plan (SMTP and API) | Paid tiers remove the "Sent with Brevo" footer [VERIFY] | The free plan probably adds Brevo branding [VERIFY]. It is a marketing-platform vendor, which is not needed here | brevo.com/features/email-api |

**Decision (04-12-2026): Resend (D-067). Amazon SES is excluded by D-068; the row above is kept for the record only.**

Original recommendation:
- **Development and staging: Resend free plan.** It costs nothing and needs no card [VERIFY]. 100 emails a day is enough for test sessions, and the API is the simplest to adapt.
- **Production: Amazon SES** if volume grows (lowest unit cost), or **Resend Pro** if a simpler setup is preferred.

The adapter interface (`EmailSender` in `packages/email`) supports both, so switching later is a configuration change plus one adapter.

**Prerequisites from you (CONFIRM WITH CLIENT):**
- A domain you own, with DNS access for the SPF, DKIM and DMARC records.
- The sender address.
- Who receives bounce and complaint reports.

## 2. Malware scanner (D-057, ADR-008)

| Option | Fit | Cost | Concerns |
|---|---|---|---|
| **ClamAV (clamd) in an isolated container** | Open source (GPL), mature, signature-based. Streams files over TCP with `INSTREAM`; our adapter already speaks it. Signatures update via `freshclam` | Software free. Needs about 1–2 GB RAM for signatures [VERIFY current figure] | Detection is signature-based, so new or targeted malware can be missed (THREAT_MODEL T21). The stream size limit `StreamMaxLength` must be raised for 100 MB documents (default about 25 MB [VERIFY in `clamd.conf` docs]). Needs a container host, so it waits for the staging phase |
| YARA rules (supplementary) | Pattern rules for document macros and scripts; could run alongside ClamAV | Free | Not an antivirus on its own, and rule maintenance falls on us |
| Cloudinary Perception Point add-on | Asynchronous scanning inside Cloudinary | Free for 50 scans/month, paid beyond (PROVIDER_FACTS C5) | Paid at real volume, so it needs your approval. It also sends customer files to a third party |
| Public multi-engine services (for example VirusTotal) | — | — | **Not suitable**: uploaded files can be shared with third parties, which is a privacy breach for customer content |

**Recommendation:** keep ADR-008, with ClamAV in an isolated container in staging and production, optionally adding YARA rules for Office macros later.

**Before the security and deployment gates, staging must show that:**
- real clamd detects the EICAR test file;
- a scanner outage leaves files quarantined (fail-closed);
- the 100 MB limit is configured;
- signature updates work.

Until then, D-057 applies: the simulated scanner is used in development and test only. Configuration refuses it in staging and production, and production customer uploads stay blocked.
