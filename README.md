# Настина полка

A small personal website: search for a book in an online library, download it, make sure it is a valid EPUB (converting with Calibre when needed) and email it to a Kindle address from your Gmail.

- **Russian queries** are searched on Flibusta (no login needed; EPUB first, then FB2/MOBI via Calibre).
- **Everything else** is searched on Z-Library (reuses the login session from your Zen browser profile).
- The UI is in Russian, mobile-first, and works from a phone over HTTPS (Tailscale Serve).

## Requirements

- Node.js 22.5+ (uses the built-in `node:sqlite`; developed on 26.x)
- Chromium (`/usr/bin/chromium`) and `playwright-core`
- Calibre's `ebook-convert` (`/usr/bin/ebook-convert`) and `unzip`
- A Gmail account with a **Google app password** (2-Step Verification must be on):
  <https://myaccount.google.com/apppasswords>
- The Gmail address must be allowed to send to your Kindle addresses in Amazon
  (*Manage Your Content and Devices → Preferences → Personal Document Settings → Approved Personal Document E-mail List*).

## Run

```bash
cd ~/Projects/nastia-kindle
npm install          # already done
npm start            # http://127.0.0.1:8787 (local only)
```

Then open **Настройки** (icon in the top-right corner) and:

1. Check the Gmail address and paste the 16-character app password → **Сохранить настройки** → **Отправить тестовое письмо** (a test email is sent to your own Gmail).
2. Recipients: the Kindle addresses. The people themselves are listed in `src/config.js`, with their Russian name forms in `public/app.js`.
3. **Z-Library**: the session is picked up from the Zen profile automatically. If it has expired, log in to `z-library.sk` in Zen and press **Обновить вход**.

### Test mode without sending real email

```bash
MAIL_MODE=file npm start
```

Every "sent" message is written as a `.eml` file to `data/outbox/` instead of going through Gmail SMTP. The EPUB copy is kept in `data/library/<jobId>/`.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | HTTP port |
| `HOSTS` | `127.0.0.1` | Comma-separated bind addresses; remote access is via `tailscale serve`, not plain HTTP |
| `DATA_DIR` | `./data` | Settings, history, browser profile, library |
| `MAIL_MODE` | — | `file` writes emails to `data/outbox` instead of SMTP |
| `CHROMIUM_PATH` | `/usr/bin/chromium` | Browser used for Z-Library |
| `EBOOK_CONVERT` | `/usr/bin/ebook-convert` | Calibre converter |

Secrets (`data/settings.json`: Gmail app password, Z-Library session cookies) are written with mode `600` and are never returned by the API — only `hasAppPassword` / `zlibrarySession` flags.

## Service (systemd user unit)

```bash
mkdir -p ~/.config/systemd/user
cp deploy/book-kindle.service ~/.config/systemd/user/   # uses %h; adjust the node path if needed
systemctl --user daemon-reload
systemctl --user enable --now book-kindle.service
systemctl --user status book-kindle.service
journalctl --user -u book-kindle.service -f
```

Logs go to the journal. On this machine `linger` is enabled for the user, so the service starts at boot.

### Phone access

The app only listens on `127.0.0.1:8787`; nothing is reachable over plain HTTP from other devices. Remote access is HTTPS through Tailscale Serve, which proxies to loopback:

- `https://<machine>.<tailnet>.ts.net/` (tailnet only)

```bash
tailscale serve --bg http://127.0.0.1:8787
tailscale serve status
# https://<machine>.<tailnet>.ts.net (tailnet only)
# |-- / proxy http://127.0.0.1:8787
```

Enabling Serve is a one-time step in the Tailscale admin console (DNS → HTTPS Certificates / the link `tailscale serve` prints). If `tailscale serve` says "Access denied", either run it with `sudo` once or run `sudo tailscale set --operator=$USER` to allow it without sudo.

### Public access

People without Tailscale open the site at a `workers.dev` address and sign in with a one-time code sent to their email. The Worker in `worker/` checks who signed in and forwards the request through Cloudflare Tunnel to `127.0.0.1:8787`, so the app itself stays closed to the internet.

- **Who can sign in:** the Cloudflare Access policy on the Worker, and the Worker's `ALLOWED_EMAILS` secret (comma-separated). Change both: `npx wrangler secret put ALLOWED_EMAILS --config worker/wrangler.jsonc`.
- **Who sees what:** the Worker passes the signed-in email to the app, which matches it to a person's `login` in `data/settings.json`. Everyone sees only their own Kindle and books; the owner (`OWNER_KEY` in `src/config.js`) sees everything, and so does anyone opening the site on the PC or over Tailscale. Set a login from the PC: `curl -H 'Content-Type: application/json' -d '{"recipients":{"nastia":{"login":"name@example.com"}}}' http://127.0.0.1:8787/api/settings`.
- **Deploy the Worker:** `npx wrangler deploy --config worker/wrangler.jsonc`.
- **Tunnel:** the `nastia-tunnel` user service (`deploy/nastia-tunnel.service`) runs `~/.local/bin/cloudflared` with the token in `~/.config/cloudflared/nastia-kindle.token`.

## How it works

```
public/            Russian single-page UI (vanilla JS, self-hosted Noto fonts)
server.js          HTTP server, JSON API, static files, cover proxy
src/config.js      settings (data/settings.json), bind hosts
src/pipeline.js    background jobs: resolve → download → convert → send; history
src/browser.js     one shared headless Chromium (persistent profile); Z-Library cookies sync from Zen/Firefox
src/sources/flibusta.js   search + EPUB / FB2 / MOBI download
src/sources/zlibrary.js   search + book page parsing + /dl/ download (Playwright)
src/convert.js     EPUB verification, Calibre conversion
src/mailer.js      Gmail SMTP via nodemailer (or file transport)
```

API: `GET /api/state`, `POST /api/search` `{q, source: auto|flibusta|zlibrary}`,
`POST /api/send` `{source, id, href, title, author, recipientKey}` → job,
`GET /api/jobs/:id`, `POST /api/settings`, `POST /api/settings/test`,
`POST /api/zlibrary/refresh`, `GET /api/history/:id/file`, `GET /api/cover?url=…` (allowlisted hosts only).

Jobs run in memory; history (last 60 entries) and the EPUB library survive restarts.

## Notes

- Z-Library is behind an anti-bot wall (DiamWall). It works with headless Chromium using a persistent profile (`data/chromium-profile`) and the Zen session cookies. If Z-Library starts returning "Access Denied", delete `data/chromium-profile` and run a search once — the profile will be recreated.
- The free Z-Library account has a daily download limit; the UI shows a clear message when it is reached.
- Flibusta occasionally returns 502/503; just retry the search. Some editions are not real e-books (e.g. an "illustrations only" compilation); pick another edition.
- Files larger than 22 MB are rejected before sending (Gmail's attachment limit).
- Everything lives on this PC (`data/`): for a move to GCP you would copy the project, set `PORT`/`HOSTS=0.0.0.0`, run Chromium + Calibre on the VM, and either re-enter the app password in Settings or copy `data/settings.json`. `tailscale serve` (or Caddy) would provide HTTPS.
