# Development infrastructure setup: MongoDB Atlas (Phase 6c)

> **Update 04-12-2026 (D-074): Redis is not used anywhere.** Skip Part B, Step 12 and every `REDIS_…` line. Only the MongoDB steps apply.

| Field | Value |
|---|---|
| Who | The project owner. You create the accounts and type the passwords yourself. **Never paste a password or connection string into the Claude conversation.** |
| Decisions | D-071 (6c authorized), D-072 (services), D-068 (no AWS), ADR-006 (Redis) |
| Cost | ₹0. Free tiers only. **Do not enter a payment card anywhere.** |
| Time | About 30–45 minutes |
| Facts checked | 04-12-2026 against the providers' own documentation. Screens change often, so anything marked [VERIFY in console] may look slightly different |

## What you will end up with

| Thing | Name to use | Used by |
|---|---|---|
| Atlas free cluster | `spectra-dev` (Google Cloud or Azure, **not AWS**) | everything |
| Development database | `spectra_dev` | the web app and worker on this machine |
| Test database | `spectra_test` | the real-database integration tests only |
| Database user 1 | `spectra-dev-app`, read and write on `spectra_dev` **only** | `.env.local` |
| Database user 2 | `spectra-test-runner`, read and write on `spectra_test` **only** | `.env.integration.local` |
| Upstash Redis database | `spectra-dev` (Google Cloud region, eviction **off**) | `.env.local` and `.env.integration.local` |

Two separate database users mean the test suite physically cannot change development data: its user has no rights on `spectra_dev`. The connection check proves this (see Step 11).

### The settings the repository reads (checked in the code)

| Variable | File (repository root, both git-ignored) | Read by |
|---|---|---|
| `MONGODB_URI` | `.env.local` | `packages/config/src/env.ts`, web app (`apps/web/src/server/runtime.ts`), worker (`apps/worker/src/main.ts`), check script |
| `REDIS_URL` | `.env.local` | `packages/config/src/env.ts`, worker Redis connection (`apps/worker/src/redis.ts`), check script |
| `MONGODB_TEST_URI` | `.env.integration.local` | 6c integration tests and `smoke:atlas -- --target=test` |
| `REDIS_TEST_URL` | `.env.integration.local` | 6c integration tests and `redis:check -- --target=test` |

`.gitignore` excludes every `.env.*` file except `.env.example`, so neither file can be committed. The scripts print only the host name, database name, role names and counts; they never print the connection string or password.

---

## Part A: MongoDB Atlas

### Step 1: Create a MongoDB Atlas account

1. Open https://www.mongodb.com/cloud/atlas/register in your browser.
2. Sign up with email, or with Google. Use an account you control; it will own the cluster.
3. Confirm your email address if asked.
4. Atlas may ask a few questions (goal, language). Any answer is fine; choose **JavaScript / Node.js** if asked.
5. If Atlas offers a **free trial of a paid cluster** or asks for a payment method, **skip it**. The free cluster needs no card.

Atlas creates an *organization* and a *project* for you. You can rename the project to `spectra-dev` (Project settings), but that is optional.

### Step 2: Create the free cluster

1. In the project, click **Create** (or **Build a Database**).
2. Choose **M0 Free**. Check that the price shows **Free**. If you see M10, Flex or any price, go back.
3. **Provider: choose Google Cloud** (or **Azure**). **Do not choose AWS** (D-068).
4. **Region:** pick the closest region the free tier offers for that provider (for India, a Mumbai or Delhi region if it is listed). Only some regions offer free clusters; any listed one is fine.
5. **Name:** `spectra-dev`.
6. **Untick "Preload sample dataset"** (we use only our own synthetic data).
7. Click **Create Deployment**.

What the free tier gives you (Atlas documentation, 04-12-2026): 0.5 GB storage, at most 500 connections, 100 operations per second, 10 GB in and 10 GB out per rolling 7 days, at most 100 databases and 500 collections. The free cluster is a 3-member **replica set**, which our code needs for transactions. Atlas pauses a free cluster after **30 days with no connections**; you can resume it from the console.

> **If Atlas shows a "Connect to your cluster" wizard that creates a database user for you:** close it or skip it if possible [VERIFY in console]. Wizard users usually get broad rights. If one is created anyway, delete it in Step 4 after making the two restricted users.

### Step 3: Choose a non-AWS hosting provider (check)

Open the cluster's overview. It shows the provider and region (for example "GCP / Mumbai"). If it says **AWS**, delete the cluster (**…** menu → **Terminate**) and create it again with Google Cloud or Azure. The free cluster has no data yet, so nothing is lost.

### Step 4: Create the two restricted database users

Go to **Security → Database Access** (newer screens: **Database & Network Access → Database Users**) [VERIFY in console].

For the **development** user:

1. Click **Add New Database User**.
2. Authentication method: **Password**.
3. User name: `spectra-dev-app`.
4. Click **Autogenerate Secure Password**. Then click **Copy** and keep it somewhere safe for a few minutes (a password manager is best). It only contains letters and numbers, so it needs no special handling.
5. Under **Database User Privileges**, do **not** pick "Atlas admin" or "Read and write to any database". Instead:
   - open **Specific Privileges** (or **Add Specific Privilege**);
   - Role: **readWrite**;
   - Database: `spectra_dev`;
   - leave Collection empty.
6. Turn on **Restrict Access to Specific Clusters** and choose `spectra-dev`.
7. Leave "Temporary user" off.
8. Click **Add User**.

For the **test** user, repeat with:
- user name `spectra-test-runner`;
- a new autogenerated password;
- **readWrite** on database `spectra_test`.

You do not need to create the databases themselves. MongoDB creates them on the first write.

If the wizard in Step 2 created another user, delete it now (**Delete** on its row).

### Step 5: Configure network access securely

Go to **Security → Network Access** (or **Database & Network Access → IP Access List**).

1. Click **Add IP Address**.
2. Click **Add Current IP Address**. This allows only the public address this computer uses now.
3. Comment: `dev machine`.
4. **Never** add `0.0.0.0/0` ("Allow access from anywhere"). Our checks assume the list is restricted.
5. Click **Confirm**. It takes about a minute to become active.

If your internet provider changes your address later, the connection check will time out. Then come back here, delete the old entry and add the current one.

TLS: Atlas always requires TLS. Our code also refuses any connection string that disables certificate checks.

### Step 6: Get the MongoDB connection string

1. On the cluster overview, click **Connect → Drivers**.
2. Driver **Node.js**, any recent version.
3. Copy the string. It looks like
   `mongodb+srv://USERNAME:PASSWORD@spectra-dev.xxxxx.mongodb.net/?retryWrites=true&w=majority&appName=spectra-dev`.
4. You will make **two** versions of it in Step 10. In each version you replace three things:
   - `USERNAME` (Atlas shows `<db_username>`) with the user name;
   - `PASSWORD` (Atlas shows `<db_password>`) with that user's password, without the angle brackets;
   - the `/` straight after `.mongodb.net` with `/spectra_dev` (development) or `/spectra_test` (tests).

   Example shape (not a real value):
   `mongodb+srv://spectra-dev-app:PASSWORD@spectra-dev.xxxxx.mongodb.net/spectra_dev?retryWrites=true&w=majority&appName=spectra-dev`

The database name after the host is **required**. Our check script refuses the string without it, and refuses a dev string that does not name `spectra_dev` or a test string that does not start with `spectra_test`. That stops a test from ever cleaning up the wrong database.

---

## Part B: Redis for BullMQ

### Which Redis service, and why not Redis Cloud free

| Service (free plan) | TLS | Limits | Verdict |
|---|---|---|---|
| **Redis Cloud** Essentials 30 MB free | **No.** redis.io: "TLS is not available for Free Redis Cloud Essentials plans" | 30 MB, 30 connections, 100 ops/s, 5 GB/month | **Not usable.** Your requirement is TLS with certificate validation; without TLS the password would cross the internet unencrypted. TLS needs a paid plan, which needs your approval |
| **Upstash** Redis free | **Yes, always on** | 256 MB data, **500,000 commands/month**, 10 GB bandwidth, 1 free database; runs on AWS or **Google Cloud** | **Recommended** (already approved for development in D-030 / ADR-006). Choose a Google Cloud region (D-068) |

Upstash's caveat: BullMQ sends commands even when queues are idle, so the monthly allowance can run out if a worker is left connected. We therefore connect the worker to Upstash **only while tests run**, measure the commands each run uses, and stop and report if the allowance looks too small. We never upgrade.

> **Important:** Upstash's pricing page says that entering a credit card upgrades the database to pay-as-you-go. **Do not add a payment method.**

### Step 7: Create the free Redis database (Upstash)

1. Open https://console.upstash.com and sign up (email, Google or GitHub). No card is needed.
2. Click **Create Database** (Redis).
3. Name: `spectra-dev`.
4. **Primary region:** choose a **GCP (Google Cloud)** region, the closest one offered. **Do not choose an AWS region.** If the free plan offers only AWS regions, stop and tell me; do not create it.
5. Leave read replicas off.
6. **Eviction: leave it OFF** (unticked). With eviction off, Redis refuses new writes when full instead of silently deleting data. That is the `noeviction` behaviour BullMQ requires.
7. Plan: **Free**. Click **Create**.

### Step 8: Check Redis compatibility with BullMQ

BullMQ's documented requirements (`docs.bullmq.io`, PROVIDER_FACTS Q1) and how we check each one:

| Requirement | How it is checked |
|---|---|
| Redis version 6.2 or newer | Step 12 prints the server version |
| `maxmemory-policy noeviction` | Upstash usually blocks the command that reads this setting, so Step 12 says **UNKNOWN**. Confirm in the console: database → **Configuration** → **Eviction** is **off** [VERIFY in console] |
| Workers use `maxRetriesPerRequest: null` | Already set in `apps/worker/src/redis.ts` |
| TLS | URL starts with `rediss://`; certificate checks stay on |
| Queues, delayed jobs, duplicate job IDs | Step 12 runs a real BullMQ round trip and cleans up after itself |

The full list in your 6c instructions (rate limiting, crash recovery, reconnection, and so on) is tested by the 6c integration suites after setup, not by this quick check.

### Step 9: Get the Redis connection URL

1. Open the `spectra-dev` database in the Upstash console.
2. In the **Connect** area, choose the **ioredis** or **redis-cli** tab, and show the password (eye icon) [VERIFY in console].
3. Copy the URL that starts with **`rediss://`** (two s's). It looks like
   `rediss://default:PASSWORD@something-12345.upstash.io:6379`.
4. Do not use the REST URL or token (`https://…`). BullMQ needs the Redis protocol URL.

---

## Part C: Put the credentials on this computer

### Step 10: Configure the local environment files

Open **PowerShell** and run (copy one line at a time):

```powershell
cd "C:\Spectra learning\learning to build saas app"
. .\scripts\dev-env.ps1
pnpm dev:secrets
notepad .env.local
```

`pnpm dev:secrets` creates `.env.local` with random development secrets if it does not exist yet. It never overwrites a value and never prints any.

In Notepad, add these two lines at the end, with your real values (no quotes, no spaces around `=`):

```
MONGODB_URI=mongodb+srv://spectra-dev-app:PASSWORD@spectra-dev.xxxxx.mongodb.net/spectra_dev?retryWrites=true&w=majority&appName=spectra-dev
REDIS_URL=rediss://default:PASSWORD@something-12345.upstash.io:6379
```

Save (Ctrl+S) and close Notepad.

Now the **test** file:

```powershell
notepad .env.integration.local
```

Notepad asks whether to create the file: click **Yes**. Add:

```
MONGODB_TEST_URI=mongodb+srv://spectra-test-runner:PASSWORD@spectra-dev.xxxxx.mongodb.net/spectra_test?retryWrites=true&w=majority&appName=spectra-dev
REDIS_TEST_URL=rediss://default:PASSWORD@something-12345.upstash.io:6379
```

`REDIS_TEST_URL` is the same Upstash URL, because the free plan has only one database. Development keys start with `spectra-dev:` and test keys with `spectra-test:` (D-073); tests delete only their own keys, and no code ever runs FLUSHALL or FLUSHDB (R45).

Save and close. Then confirm that git ignores both files. This prints the ignore rule and **does not** show the contents:

```powershell
git check-ignore -v .env.local .env.integration.local
```

You should see two lines mentioning `.gitignore`. If you see nothing, stop and tell me.

### Step 11: Verify the database connection

```powershell
pnpm --filter @spectra/database smoke:atlas
pnpm --filter @spectra/database smoke:atlas -- --target=test
```

Each run prints one line per check and ends with `RESULT: PASS`. For example:

```
target=dev host=spectra-dev.xxxxx.mongodb.net database=spectra_dev
PASS  replica set: setName=present version=8.0.x
PASS  tls: required by the URI rules and the driver
PASS  least privilege (roles): readWrite@spectra_dev
PASS  least privilege (other database): refused (Unauthorized)
PASS  transactions: commit=2/2 afterRollback=2/2
PASS  unique index: duplicate refused (code 11000)
PASS  collection validation: invalid document refused (code 121)
INFO  usage (this database): ...
RESULT: PASS
```

"refused (Unauthorized)" is the **good** result: it proves the user cannot write anywhere else. The check creates a few temporary collections with synthetic data and deletes them again.

### Step 12: Verify the Redis connection

```powershell
pnpm --filter @spectra/worker redis:check
pnpm --filter @spectra/worker redis:check -- --target=test
```

Expected: PASS for tls, authentication, version, the three BullMQ checks and cleanup. `eviction policy` will probably say INFO "confirm Eviction is OFF". That is expected on Upstash; just confirm it in the console as in Step 8. Each run uses only a few hundred Redis commands.

### What to send me

Copy only the **PASS / FAIL / INFO / RESULT lines** from Steps 11 and 12 into the conversation. They contain no secrets. **Never paste the `.env` files or a connection string.** If something fails, the table below usually explains why.

| Message | Likely cause | Fix |
|---|---|---|
| `NOT EXECUTED: MONGODB_URI is not set` | The line is missing or misspelled, or the file was saved as `.env.local.txt` | Re-open with `notepad .env.local`; check the spelling |
| `MongoServerSelectionError` or a timeout | This computer's IP is not in the Atlas access list, or the cluster is still starting | Step 5: add the current IP; wait a minute |
| `bad auth` / `Authentication failed` | Wrong user name or password, or angle brackets left in | Reset the user's password in Atlas (Step 4) and update the file |
| `the URI has no database name` / `must be named spectra_dev` | The `/spectra_dev` or `/spectra_test` part is missing | Step 6, point 4 |
| `least privilege (roles)` FAIL | The user has broad rights (e.g. Atlas admin) | Edit the user: only readWrite on its own database |
| `a cloud Redis must use rediss://` | The URL starts with `redis://` or `https://` | Step 9: copy the `rediss://` URL |
| Redis `ECONNRESET` / timeout | Wrong URL, or Upstash is temporarily down | Re-copy the URL; try again later |

## Free-tier usage: where to look

- **Atlas:** cluster → **Metrics** (connections, operations, network) and **Collections** (data size). Limits: 0.5 GB, 500 connections, 100 ops/s.
- **Upstash:** database → **Usage**: commands this month (limit 500,000), storage and bandwidth.

I check usage before and after each integration test run and include the numbers in the 6c report. Please do not leave `pnpm dev` (the worker) running against these services when you are not working on the project.

## Removing access later

- Delete a database user or IP entry in Atlas → **Security**. The connection stops working immediately.
- Rotate a password: Atlas → Database Access → **Edit** → new password, then update the file.
- Upstash: database → **Reset password** [VERIFY in console], then update both files.
