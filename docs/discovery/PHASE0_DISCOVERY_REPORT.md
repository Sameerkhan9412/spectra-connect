# Phase 0 — Discovery Report

| Field | Value |
|---|---|
| Project | Spectra Connect (working title) |
| Phase | 0 — Discovery |
| Date | 02-12-2026 |
| Status | COMPLETE: waiting on answers to the critical questions (§9) before Phase 1 |
| Source of authority | `Spectra_Connect_Master_Prompt.md` (proposed baseline, **not** an approved PRD) |

Legend: **[FACT]** verified in this session · **[ASSUMPTION]** needs confirmation · **[RISK]** · **[VERIFY]** must be checked against official sources at the named gate.

---

## 1. Project understanding

- **Objective:** a multi-tenant B2B SaaS/CPaaS that lets businesses send WhatsApp messages through the official Meta API. It covers campaigns, a shared inbox, automation, a developer API with OTP, and a prepaid wallet billed by the platform (partner-managed).
- **Classification:** B2B SaaS / CPaaS, MVP stage, new project, Phase-wise execution mode.
- **Profiles activated:** Standard full-stack web, SaaS, API-only (developer API). No other profiles apply; AI/RAG is explicitly out of scope.
- **Reference products:** WATI, Interakt, AiSensy.
- **Highest-risk domains:** money (wallet ledger and payments), tenant isolation, Meta policy compliance (consent, templates, limits), and confidential media.

## 2. Workspace inspection [FACT]

| Item | Finding |
|---|---|
| Project folder | Holds only `Spectra_Connect_Master_Prompt.md` (66 KB). No code, config or docs existed before this report. |
| Git | **Not a git repository.** Proposal: `git init` plus `.gitignore` at the start of Phase 4, or earlier if you want the docs versioned now. Needs your approval. |
| OS | Windows Server 2022 Standard **Evaluation**, 16 GB RAM, ~114 GB free on C:. Hardware virtualization is enabled. |
| Node.js | v24.22.1, npm 12.2.1, corepack 0.36.0 |
| pnpm | **Not installed.** Can be enabled with `corepack enable pnpm` (modifies the Node install directory, so it needs approval). |
| Git CLI | 2.55.0 |
| Docker | CLI 29.8.2 installed, but the **daemon is not reachable** (Docker Desktop is not running). Docker Desktop does not officially support Windows Server, so this needs checking. |
| WSL | **Not installed** (`wsl --status` printed usage). |
| MongoDB / mongosh / Redis | **Not installed locally.** |
| Python | 3.12 (tooling only) |

**Impact:** the required local stack (a MongoDB replica set, Redis and Docker Compose) cannot run on this machine yet. This is blocker **B1**.

## 3. Capability discovery (skills, agents, tools) [FACT]

**Project-level:** no `.claude/`, `CLAUDE.md`, skills, agents, rules or hooks existed. This session created a minimal `CLAUDE.md`.

**Available and relevant:**

| Capability | Use in this project |
|---|---|
| Built-in `code-review`, `security-review`, `simplify` | Gate 4 and Gate 6 reviews |
| Built-in `run` | Launch the app and verify GUI behavior (Phase 5 onward) |
| Built-in `init` | Not needed, because CLAUDE.md was written by hand |
| Agents: `general-purpose`, `Explore`, `Plan` | Plan: architecture alternatives (Phase 2). Explore: codebase sweeps. general-purpose: independent reviewers and test runner. |
| `anthropic-skills:xlsx` | Spreadsheet-ready QA matrices and the requirements traceability export |
| `anthropic-skills:docs` / `docx` / `pdf` | Optional export of the PRD and SRS |
| `artifact-diagramming` | Optional visual architecture or sequence diagrams |
| WebSearch / WebFetch | Verifying official provider documentation, with retrieval dates |

**Available but not relevant:** the Neon plugin (Postgres, which conflicts with the MongoDB requirement, so it will not be used), Gmail and Google Workspace connectors (never used without explicit request), and `claude-api` (AI is out of scope).

**Missing (none of the A10.7 specialists are installed):** whatsapp-policy-reviewer, billing-integrity-reviewer, media-security-reviewer, tenant-isolation-reviewer, automation-engine-reviewer, and any Next.js, MongoDB, Cloudinary, Razorpay or Meta-specific skills.
→ **Equivalent procedure:** I'll follow official documentation directly and use general-purpose subagents with reviewer checklists. **Proposal:** at Phase 4, create **project-level** (not user-level) agents in `.claude/agents/`, consolidating the five reviewers into three: `tenant-isolation-reviewer`, `billing-integrity-reviewer`, `integration-policy-reviewer` (WhatsApp, media and webhooks). Needs your approval.

## 4. Requirements status

**Confirmed by the master prompt (required):** Next.js, MongoDB, Cloudinary, official Meta API only, WhatsApp only, partner-managed billing only, tenant isolation, consent and opt-out enforcement, no live messages or charges without approval, mocks first.

**Proposed (need approval at Gate 1 or 2):** the INR 1,999 monthly plan plus prepaid credits, Razorpay, Auth.js, BullMQ/Redis, Socket.IO, React Flow, Turborepo, Docker Compose, Nginx, GitHub Actions and the collection list.

**Undefined (A6, A8, so I must propose targets at Gate 1 rather than invent them):** users, concurrency, data volume, latency and availability targets, retention, RTO/RPO, budget.

## 5. Findings that may change the proposed stack

1. **Auth.js status [FACT, retrieved 02-12-2026].** Auth.js (NextAuth) has been maintained by the Better Auth team since September 2025. It receives security patches, and the maintainers recommend Better Auth for new projects. Better Auth also joined Vercel in July 2026.
   **Recommendation (decide at Gate 2):** evaluate **Better Auth** in place of Auth.js. Built-in organization/multi-tenant membership, 2FA/TOTP, API key and MongoDB adapter support map directly onto the TEN, MFA and API requirements. Each needed plugin must be verified against current docs.
2. **Meta pricing is volatile [FACT that it changed; rates VERIFY].** Meta moved to per-message pricing on 1 July 2025. Secondary sources report a revised India rate card effective 1 October 2026 (marketing ≈ ₹0.8631, utility/auth ≈ ₹0.115, utility inside the service window now chargeable). I have **not** verified these against Meta's official rate card. This confirms A10.3: prices must be versioned, effective-dated snapshots managed by the admin, never constants in code.
3. **Partner-managed billing eligibility (critical business blocker, B2).** For Spectra to bill tenants for Meta charges, it must either (a) be an approved Meta Solution Partner with a credit line, or (b) resell through an authorized BSP that permits this. A "Tech Provider" arrangement typically has the customer pay Meta directly, which the prompt prohibits without approval [VERIFY with Meta/BSP]. This choice decides the WhatsApp adapter design, onboarding flow (Embedded Signup vs. BSP onboarding) and the cost model.
4. **Prepaid wallet regulation [RISK, NEEDS LEGAL REVIEW].** In India, prepaid stored value can fall under RBI PPI rules. Closed-system credits redeemable only for the issuer's own services are commonly treated differently, but this is a legal question I cannot answer. GST on subscriptions and credits also needs a qualified review.
5. **Cloudinary free-tier constraints [VERIFY at Gate 2].** Authenticated delivery, signed uploads and upload notifications must be confirmed as available on the plan you'll use. Malware scanning is usually an add-on and may be paid, which conflicts with `paid_services_allowed: false`. A fallback scanning strategy (e.g. ClamAV in the worker) needs a decision.
6. **Public HTTPS for webhooks.** Meta and Razorpay webhooks need a public HTTPS endpoint. Local development needs a tunnel (e.g. cloudflared or ngrok), which **exposes a local service publicly** and needs your approval when we reach Phase 6. Until then, webhook fixtures are replayed locally.

## 6. Proposed scope strategy (for Gate 1)

The core feature list is very large for a one-person team. I'll propose MoSCoW slicing at Gate 1, roughly:

- **Release 1 (Must):** TEN (tenant/RBAC/MFA), WA connection (mocked adapter, then sandbox), CRM with consent, TPL, wallet ledger, CAM (template campaigns), INBOX (basic), MEDIA (core), ADMIN (minimal), audit logs.
- **Release 2 (Should):** AUTO (visual flows), developer API + OTP, signed outbound webhooks, REPORT exports, subscriptions/invoices automation.
- **Could / Future:** multiple numbers per tenant, advanced segmentation, custom reports, plus everything in `future_features`.

## 7. Preliminary architecture direction (not yet a decision)

A modular monolith (pnpm + Turborepo). `apps/web` is Next.js (UI and REST route handlers). `apps/worker` runs BullMQ (campaign dispatch, webhook processing, automation runs, reconciliation). There's no separate realtime app unless justified: Socket.IO hosting with Next.js needs a custom server or a sidecar, and I'll evaluate that at Gate 2. MongoDB (replica set) is the source of truth, including the ledger and outbox; Redis handles queues and rate limits only. Provider adapters (`whatsapp`, `payments`, `media`) have mock implementations by default.

## 8. Risks and costs (summary — full register in `project-management/RISKS.md`)

| ID | Risk | Severity |
|---|---|---|
| B1 | Local infrastructure missing (Docker daemon, WSL, MongoDB, Redis) on Windows Server | High (blocks Phase 4) |
| B2 | Partner-managed billing eligibility unresolved | Critical (blocks production; shapes architecture) |
| R3 | Prepaid credits and GST legal treatment | High |
| R4 | Scope vs. team size (1) | High |
| R5 | Meta pricing/policy volatility | Medium (handled by versioned pricing) |
| R6 | Auth library choice (Auth.js maintenance mode) | Medium |
| R7 | Paid-only features (malware scan, BSP fees, hosting, domain) vs. "no paid services" | Medium |
| R8 | Evaluation edition of Windows Server (license expiry could interrupt dev environment) | Low–Medium |

**Costs:** none incurred. All development stays on free tiers, mocks and sandbox/test modes (Razorpay test mode, Meta test number) until you authorize spending.

## 9. Consolidated critical questions

**Business**
1. **Purpose:** is this a real commercial launch by Spectra Technologies, or primarily a learning/portfolio build? This sets how much legal and billing rigor is mandatory versus simulated.
2. **Meta access path:** do you have (or plan to apply for) Meta Solution Partner status with a credit line, or will you build on an authorized BSP? If a BSP, which one? Is a Meta Business account and verified business available?
3. **Legal entity and payments:** is there a registered entity (and GSTIN) able to open a Razorpay account? Until then I'll use Razorpay test mode only.
4. **Pricing:** confirm the ₹1,999/month plan (GST inclusive or exclusive?), the minimum recharge, the markup model (percentage or fixed per message), and whether unused credits expire or are refundable.
5. **Brand:** keep "Spectra Connect" as the working title for now?

**Scope and priority**

6. Do you accept the Release 1 / Release 2 split in §6? Which modules matter most to you first?
7. Expected scale for the first year (tenants, contacts per tenant, messages per day)? A rough order of magnitude is enough; I'll turn it into proposed NFR targets.

**Environment**

8. **Local infrastructure (B1):** which option do you prefer?
   - (a) Get Docker working on this machine (start Docker Desktop, or install WSL2/Docker Engine). This is a system change on your machine.
   - (b) Install MongoDB Community natively as a single-node replica set, and use Memurai/Redis-compatible software for Windows.
   - (c) Use free cloud dev instances (MongoDB Atlas M0 and a free Redis tier). These are external services, but free.
   - Separately, tests can use `mongodb-memory-server` replica sets regardless of the choice above.
9. May I run `corepack enable pnpm` and `git init` when Phase 4 starts?
10. Hosting/budget: any preference or monthly ceiling for staging/production (VPS vs. PaaS)? A deferred answer is fine; it's only needed by Phase 9.

**Technical approvals (can be answered at Gate 2 instead)**

11. Do you approve evaluating **Better Auth** in place of Auth.js?
12. May I create project-level agents and skills under `.claude/` in Phase 4?

## 10. Next steps

1. You answer §9 (partial answers are fine; anything unanswered becomes a stated assumption).
2. **Phase 1:** PRD/SRS, requirement IDs (TEN-001…), requirements matrix, role/permission matrix, pricing and onboarding decisions, policy risks, proposed NFR targets → **Gate 1 approval**.
3. No code, installs, accounts, tunnels or external calls beyond read-only documentation lookups until approved.

## Sources (retrieved 02-12-2026)

- [Auth.js is now part of Better Auth — Better Auth blog](https://better-auth.com/blog/authjs-joins-better-auth)
- [Auth.js is now part of Better Auth — GitHub discussion #13252](https://github.com/nextauthjs/next-auth/discussions/13252)
- [Better Auth joins Vercel](https://better-auth.com/blog/better-auth-joins-vercel)
- [Pricing on the WhatsApp Business Platform — Meta for Developers](https://developers.facebook.com/docs/whatsapp/pricing)
- [Secondary: India rates from 1 Oct 2026 — Free Press Journal](https://www.freepressjournal.in/tech/how-much-does-india-have-to-pay-for-whatsapp-messages-from-october-1)
- [Secondary: WhatsApp pricing guide — Courier](https://www.courier.com/guides/whatsapp-pricing)
