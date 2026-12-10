# Deployment

## Local
`npm ci --ignore-scripts && npm test && npm run build && npm start`. Open localhost:4173. The included server is for local verification, not hardened internet hosting.

## Independent static production
Publish **dist/** only to a static host that supports HTTPS and JavaScript modules (e.g. a self-hosted Caddy/Nginx site). Set correct MIME types for .mjs and .json, compression, and `X-Content-Type-Options: nosniff`. Keep private repository private. GitHub Pages availability from a private repo depends on plan and site visibility; do not assume it is free or private. No hosting deployment is claimed. Do not publish user private backups.

## Embedding the public profile on hugoxk.github.io
1. In Aerion choose **导出公开 profile.json**. Inspect contents; no date, route or registration.
2. Place the reviewed profile.json alongside widget.html and widget.mjs on the static host. Re-publish the aggregate profile after each update.
3. After verifying the widget URL, add the following separately to the homepage (not modified in this work):

```html
<iframe src="https://YOUR-AERION-HOST/widget.html"
        title="我是飞友 · Aerion"
        width="100%" height="420"
        loading="lazy" referrerpolicy="no-referrer"
        style="border:0;border-radius:14px"></iframe>
```

Use a separate origin to isolate browser storage; configure frame-ancestors on the widget to permit the homepage. Production should set security headers independently of the development server. Keep the private app separate from the widget's public deployment if desired; publish only widget.html, widget.mjs, style.css and approved profile.json.

## Long-lived mission worker
Export private JSON, store locally with restricted permissions, run `npm run mission -- /absolute/path/to/state.private.json`. Writes via restricted temporary file + rename with an exclusive lock. For a persistent process run `npm run mission -- /absolute/path/to/state.private.json --interval 3600` (seconds 60–86400; Ctrl-C to stop). After a crash a stale .lock file must be inspected and removed only when the original process is confirmed absent. A local scheduler can also invoke the one-shot command; set working directory to repository root. Import the resulting file into Aerion after backing up existing state. No continuous service or scheduler is installed by default, and browser and CLI do not automatically synchronize.
