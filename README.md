# ovh.craftum.pl: OVH dedicated server stock

A static page listing every OVHcloud dedicated server configuration, with its stock per datacenter and PLN/EUR prices. It has filters, sorting and in-browser stock alerts. It's rebuilt every 15 minutes by GitHub Actions and served by a static-assets-only Cloudflare Worker. No backend, no tracking.

## How it works

- `scripts/build.mjs` (Node 22, no dependencies) fetches OVH's **public, unauthenticated** API:
  - `GET /v1/dedicated/server/datacenter/availabilities`: stock for each plan + RAM + storage config, per datacenter
  - `GET /v1/order/catalog/public/{eco,baremetalServers}?ovhSubsidiary={PL,IE}`: plans, addons, prices, CPU/RAM/disk specs

  It joins them (config price = plan + RAM addon + storage addon (+ system storage), for 1/12/24-month commitment) and writes `dist/data.json`.
- "Last in stock" history: each build reads the previous `data.json` from the live site (`PREV_DATA_URL`) and carries over per-datacenter timestamps, kept for 90 days.
- `src/index.html` is the whole frontend: vanilla JS, inline CSS. Filter state lives in the URL, so links are shareable.
- **Alerts:** watches are saved in `localStorage`. While a tab with the site is open, it polls `data.json` (every 5 to 60 min, configurable) and fires a browser `Notification` when a watched config appears in stock in a chosen datacenter. You can export and import watches as JSON. Nothing leaves the browser. This does not work when no tab is open, since that would need Web Push plus a backend.

## Local development

```sh
nix-shell -p nodejs_22 --run 'OVH_CACHE_DIR=.cache PREV_DATA_URL= node scripts/build.mjs'
nix-shell -p python3 --run 'python3 -m http.server -d dist'
```

`OVH_CACHE_DIR` caches the raw API responses (~60 MB) so repeated builds don't re-download.

## Deployment

`wrangler.toml` defines a static-assets-only Worker serving `dist/`, bound to the custom domain `ovh.craftum.pl` (`custom_domain = true`, so Cloudflare manages the DNS record and certificate).

- Manual: `nix-shell -p nodejs_22 --run 'node scripts/build.mjs && npx wrangler@4.172.1 deploy'`
- CI: `.github/workflows/update.yml` runs every 15 minutes, on push, and manually. It needs the repo secret `CLOUDFLARE_API_TOKEN` (use the "Edit Cloudflare Workers" token template). Optional repo variable `SITE_URL` (default `https://ovh.craftum.pl`) is where the build reads the previous data.json.

If any OVH request fails, the build exits non-zero and nothing gets deployed, so the last good snapshot stays live.
