# Timetracker

Single-user time tracker. Bun server (`src/server.ts`) + one static page (`static/index.html`), SQLite in `$DATA_DIR`.
Deployed on radify as `timetracker` (https://timetracker.akwiat.com), allowlisted to one email; the server also
checks `X-Auth-Email` against `ALLOWED_EMAIL` and only trusts it on connections from Caddy.

- Dev: `bun run dev` → http://127.0.0.1:8787
- Deploy: `./deploy.sh`
