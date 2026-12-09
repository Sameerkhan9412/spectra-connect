# Cloudinary (development) runbook

Free plan only; never add a payment card. Credentials live only in the git-ignored `.env.local`.

## Setup
1. Sign up at cloudinary.com (free), verify the email.
2. Dashboard, Settings, API Keys: note **Cloud name**, **API Key**, **API Secret**.
3. In `.env.local` set exactly:
   ```
   MEDIA_STORAGE=cloudinary
   CLOUDINARY_URL=cloudinary://<API_KEY>:<API_SECRET>@<CLOUD_NAME>
   ```
   Keep `SCANNER=mock` in development (simulated; real scanning is required before production, R58).
4. Never paste these values into a chat, ticket or commit.

## Checks
| Command | What it does |
|---|---|
| `pnpm --filter @spectra/media check:cloudinary` | One read-only call; prints PASS or FAIL only |
| `pnpm test:cloudinary` | Adapter tests, then the application's media service, against the real account. Synthetic files only, under `spectra-dev-test/<run>/`; all created objects are deleted at the end |

## Facts learned against the real account
See PROVIDER_FACTS C6-C9: raw files carry the extension in the public ID; images may be normalised, so Cloudinary's reported size is authoritative; unsigned delivery URLs do not serve authenticated files.

## If something looks wrong
- `FAIL authenticated lookup`: wrong key, secret or cloud name; regenerate the key in the dashboard and update `.env.local`.
- Leftover test objects: delete the `spectra-dev-test` folder in the Cloudinary Media Library.
- Credits used up (R60): wait for the next period; do not upgrade without the owner's approval.
