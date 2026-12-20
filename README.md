# Warmer

A personal web-based CPU + WebGL2 GPU warming utility designed for **iOS Safari** (tested for iPhone 15 Pro Max) with continuous Screen Wake Lock and **no auto-shutoff timer**. It runs until you manually stop it or close the tab.

## Architecture

- **Multi-threaded CPU load (Blob Web Workers):** Spawns configurable inline Blob Web Workers running tight floating-point, trigonometric, and cache-thrashing loops off the main thread so UI controls remain responsive.
- **Configurable GPU load (WebGL2 + WebGL1 fallback):** Drives a heavy fragment shader with configurable iteration depth (up to 512+ iterations) and multi-pass rendering per frame. Automatically falls back to WebGL1 when WebGL2 is unavailable and recovers cleanly from WebGL context loss (`webglcontextlost` / `webglcontextrestored`).
- **Continuous Wake Lock:** Acquires the Screen Wake Lock API (`navigator.wakeLock`), pairs it with an iOS Safari silent `<video playsinline>` keep-awake fallback, and re-acquires the lock on `visibilitychange` when returning to the tab.
- **Cloudflare Workers Static Assets:** Built with Vite (`@cloudflare/vite-plugin`) and deployed via the official Cloudflare `cf` CLI using [`cloudflare.config.ts`](./cloudflare.config.ts).

## Local Development

Requires **Node.js 22.18+** (`cf` CLI requirement).

```bash
# Install dependencies
npm install

# Start the local Vite dev server
npm run dev

# Type-check with TypeScript
npm run typecheck

# Run unit tests (Vitest)
npm test

# Build Cloudflare Build Output locally
npm run cf:build

# Preview the Cloudflare deploy without uploading (no credentials required)
npm run cf:deploy:dry
```

## Cloudflare & GitHub Actions Deployment

The site is served at the custom domain **https://warmer.ryanfung.dev** (configured via `domains` in [`cloudflare.config.ts`](./cloudflare.config.ts), with `workersDev: true` keeping the `workers.dev` URL active alongside it).

Production deployments are automated by [`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml):

- **Pull requests** run `npm ci`, `npm run typecheck`, `npm test`, `npx cf build`, and `npx cf deploy --prebuilt --dry-run`.
- **Pushes to `main`** (and manual `workflow_dispatch` runs) run the same verification steps and then deploy with `npx cf deploy --prebuilt`.

### 1. Create a Cloudflare API Token

1. Sign in to the [Cloudflare Dashboard](https://dash.cloudflare.com/) and open **My Profile → API Tokens** (or go directly to `https://dash.cloudflare.com/profile/api-tokens`).
2. Click **Create Token**.
3. Use the **Edit Cloudflare Workers** template (or create a custom token with at least **Account → Workers Scripts: Edit** permission; include **Account → Account Settings: Read** if needed).
4. Scope the token to your target Cloudflare account and click **Continue to summary → Create Token**.
5. Copy the generated token value (it is shown only once).

### 2. Find Your Cloudflare Account ID

1. In the [Cloudflare Dashboard](https://dash.cloudflare.com/), select your account.
2. Copy the 32-character **Account ID** from the URL (`https://dash.cloudflare.com/<ACCOUNT_ID>/...`) or from **Workers & Pages → Overview** in the right-hand sidebar.

### 3. Add GitHub Actions Secrets

1. Open your GitHub repository and navigate to **Settings → Secrets and variables → Actions**.
2. Under **Repository secrets**, click **New repository secret** and add both secrets:
   - `CLOUDFLARE_API_TOKEN` — the API token from step 1
   - `CLOUDFLARE_ACCOUNT_ID` — the Account ID from step 2

Once both secrets are configured, every push to `main` automatically builds, tests, dry-runs, and deploys the site to Cloudflare Workers Static Assets via `npx cf deploy --prebuilt`. You can also trigger a manual deploy anytime from the **Actions → Deploy to Cloudflare → Run workflow** tab.
