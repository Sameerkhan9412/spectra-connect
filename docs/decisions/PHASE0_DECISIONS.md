# Phase 0 — Recorded Decisions and Authorizations

- **Decided by:** project owner (user)
- **Recorded:** 02-12-2026
- **Status:** these decisions are authoritative. Items marked *provisional* are business defaults that remain open for qualified review.

| ID | Topic | Decision |
|---|---|---|
| D-001 | Objective | Build a commercial-ready multi-tenant WhatsApp Automation SaaS/CPaaS. The MVP is built and tested on free tiers, sandboxes, mocks and synthetic data. The architecture must support commercial deployment without a major rewrite. |
| D-002 | WhatsApp | Official Meta WhatsApp Business Cloud API only. Provider-independent integration layer with a **mock adapter** (dev/test) and a **Meta Cloud API adapter**; an authorized Solution Partner adapter must be possible later. Onboarding uses official Meta mechanisms. No unofficial WhatsApp Web libraries. No real messages without explicit approval. Do not assume partner permissions or credit-line access. |
| D-003 | Managed billing | Partner-managed billing is the intended model (subscription + prepaid credits paid to Spectra). **Eligibility is unresolved and remains a production blocker (B2).** |
| D-004 | Payments | Razorpay, **test mode only** during development. No production activation. Company registration, GSTIN and merchant KYC details will be supplied later. Missing business credentials must not block local development. |
| D-005 | Subscription | ₹1,999/month per organization (intended). |
| D-006 | Billing defaults (*provisional*) | GST-exclusive pricing (pending qualified review); minimum recharge ₹500; configurable message pricing; markup can be fixed or a percentage; no automatic credit expiry; refunds only through an approved policy and an audited admin workflow; INR currency. Pricing must be configurable by authorized admins without code changes. |
| D-007 | Billing mechanics | Immutable ledger; available and reserved balances; atomic updates; idempotent payments; cost estimation; reservation before execution; settlement on verified billable events; release of unused reservations; refund and adjustment records; versioned pricing; reconciliation; no negative balances or duplicate deductions; financial audit logs; integer minor units (paise). |
| D-008 | Credits (legal) | Credits are treated as non-transferable messaging-service credits, subject to qualified legal review. No claim of RBI or other regulatory compliance. |
| D-009 | Naming | Project "Spectra Connect", repository `spectra-connect`, category WhatsApp Automation SaaS / CPaaS, organization Spectra Technologies. Branding must be configurable. |
| D-010 | Releases | Two-release strategy approved (see PRD §5). Any legally or operationally mandatory invoicing must be complete before accepting real customer payments, regardless of release. |
| D-011 | Scale (*provisional engineering targets*) | 100 organizations; 50 concurrent dashboard users; up to 10,000 contacts per org and 1,000,000 total; 100,000 messages per day overall; peak campaign 10,000 recipients. These are not forecasts or SLAs and must be validated by load testing. |
| D-012 | Dev infrastructure | Option C: MongoDB Atlas free tier (if suitable), a cloud Redis compatible with BullMQ, Cloudinary free tier, local Next.js and workers, Razorpay test mode, mock WhatsApp and the Meta test environment once credentials exist. Before choosing Redis, verify BullMQ compatibility, TLS, connection limits, memory, eviction policy and free-tier limits. Use a replica-set-capable MongoDB. Docker Desktop is **not** a mandatory dependency on Windows Server 2022. |
| D-013 | Mandatory providers | MongoDB (primary DB) and Cloudinary (primary media) cannot be replaced without approval. |
| D-014 | Git | Local git authorized (done 02-12-2026). No secrets or env files committed. No push without approval. |
| D-015 | pnpm | Project-local pnpm via a supported Corepack procedure is authorized in Phase 4, after verifying Node and Corepack versions. No system-wide installs without approval. |
| D-016 | Costs | No purchase of hosting, subscriptions, domains, paid APIs or add-ons without explicit approval. Cost estimates come before any paid request. A Linux environment is preferred. |
| D-017 | Auth | Compare Auth.js and Better Auth at Gate 2 on the user's criteria; record the result in an ADR. No final choice before architecture approval. |
| D-018 | Skills and agents | Project-level `.claude/` skills, agents and rules are authorized in Phase 4. Reuse before creating. Consolidate roles, but keep security, financial-integrity and testing reviews independent. No global config changes. |
| D-019 | Cloudinary | All listed media types. Signed uploads, server-side authorization, tenant asset organization (folders are not isolation), authenticated delivery for confidential assets, validation, metadata, quotas, usage, retention, secure WhatsApp media flow, malicious-upload protection. If a paid scan add-on is unavailable, evaluate an isolated open-source scanner. Files stay quarantined when scanning is required; controls are never silently disabled. |
| D-020 | Architecture baseline | Next.js App Router, TypeScript, MongoDB (Mongoose or a justified alternative), Cloudinary, Redis, BullMQ, React Flow, Tailwind, shadcn/ui, Node workers, Razorpay, WhatsApp Cloud API, Zod, Vitest, Playwright, Docker (future Linux deploy), GitHub Actions, pnpm + Turborepo (subject to review). Modular monolith with independent workers. No microservices, Kubernetes or Kafka in the MVP. No external LLM APIs or AI features in the product. |
| D-021 | Phase 1 | Authorized. Stop at Gate 1. No implementation, production accounts, paid services, public tunnels or Phase 2 without explicit approval. |
