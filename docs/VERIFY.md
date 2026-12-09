# Verification

- Original /mnt/data/aerion-v0.1.zip not found; no original baseline diff possible.
- Homepage source reviewed locally; live homepage text and data terms reviewed online.
- npm install --package-lock-only --offline: pass; runtime dependencies: zero.
- npm test: 7/7 pass (flight schema, import, CSV, Pacific arc, public confidentiality, mission lifecycle, restore).
- npm run build: pass.
- Browser headless launch in restricted shell: blocked (Chrome process aborted). See follow-up verification if available.
- CI workflow is present; remote execution depends on actual repository access.
- No real flights, credential, live flight sources or payment service included.
