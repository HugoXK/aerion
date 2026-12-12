# Deployment

## Local
`npm ci --ignore-scripts && npm test && npm run build && npm start`. Open localhost:4173. The included server is for local verification, not hardened internet hosting.

## Independent static production
Publish **dist/** only to a static host that supports HTTPS and JavaScript modules (e.g. a self-hosted Caddy/Nginx site). Set correct MIME types for .mjs and .json, compression, and `X-Content-Type-Options: nosniff`. The source repository is public; never publish a workspace backup or `.private.json` file. GitHub Pages can serve `dist/` from a public repository; a private repository would need a paid plan. No hosting deployment is claimed.

## I am an aviation enthusiast on hugoxk.github.io
1. In Aerion choose **导出公开档案 JSON**. The downloaded snapshot contains only aggregate counts, airline/aircraft code counts, the taxonomy version, a generation time and a content signature; no date, route, flight number, seat, registration or note. In the local workspace service, **发布到本地服务** instead stores the same snapshot and serves it at `/profile.json`; both paths produce the same signed bytes.
2. Place the reviewed profile.json alongside widget.html, widget.mjs, profile-schema.mjs and style.css on the static host. Re-publish after each update. The widget validates the snapshot version, allow-list and signature before rendering.
3. To withdraw a published identity, choose **撤销发布** and replace the hosted profile.json with the newly downloaded revoked file (or publish the revoked snapshot through the local service). The widget then refuses the snapshot with the revocation time. Revocation is local: the old file remains readable if it is still hosted, so overwrite or remove it on the static host.
4. After verifying the widget URL, add the following separately to the homepage (not modified in this work):

```html
<iframe src="https://YOUR-AERION-HOST/widget.html"
        title="我是飞友 · Aerion"
        width="100%" height="420"
        loading="lazy" referrerpolicy="no-referrer"
        style="border:0;border-radius:14px"></iframe>
```

Use a separate origin to isolate browser storage; configure frame-ancestors on the widget to permit the homepage. Production should set security headers independently of the development server. Keep the private app separate from the widget's public deployment if desired; publish only widget.html, widget.mjs, profile-schema.mjs, style.css and approved profile.json.

## Long-lived mission worker
Export private JSON, store locally with restricted permissions, run `npm run mission -- /absolute/path/to/state.private.json`. Writes via restricted temporary file + rename with an exclusive lock. For a persistent process run `npm run mission -- /absolute/path/to/state.private.json --interval 3600` (seconds 60–86400; Ctrl-C to stop). After a crash a stale .lock file must be inspected and removed only when the original process is confirmed absent. A local scheduler can also invoke the one-shot command; set working directory to repository root. Import the resulting file into Aerion after backing up existing state. No continuous service or scheduler is installed by default, and browser and CLI do not automatically synchronize.
