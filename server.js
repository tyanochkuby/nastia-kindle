import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { PORT, PUBLIC_DIR, RECIPIENT_KEYS, getBindHosts, getSettings, updateSettings } from './src/config.js';
import { closeBrowser, syncZlibraryFromBrowsers } from './src/browser.js';
import { searchFlibusta } from './src/sources/flibusta.js';
import { searchZlibrary, checkZlibrarySession } from './src/sources/zlibrary.js';
import { smtpConfigured, sendTestEmail } from './src/mailer.js';
import { createJob, getHistory, getJob, listJobs, findHistoryFile } from './src/pipeline.js';
import { canSee, checkSettingsChange, recipientFor, requireOwner, settingsFor, viewerOf } from './src/viewer.js';
import { AppError, fetchWithTimeout, isCyrillicQuery, readBody } from './src/util.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof AppError) {
    sendJson(res, err.status || 500, { error: err.code || 'error', message: err.message });
    return;
  }
  console.error('[server] unhandled error:', err);
  sendJson(res, 500, { error: 'internal', message: 'Что-то пошло не так. Попробуйте ещё раз.' });
}

async function readJson(req, limit = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new AppError('Слишком большой запрос', { code: 'too_large', status: 413 });
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    throw new AppError('Некорректный JSON в запросе', { code: 'bad_json', status: 400 });
  }
}

function serveStatic(req, res, url) {
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { return sendJson(res, 400, { error: 'bad_path' }); }
  if (pathname === '/') pathname = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 404, { error: 'not_found' });
  let stat;
  try { stat = fs.statSync(file); } catch { return sendJson(res, 404, { error: 'not_found', message: 'Страница не найдена' }); }
  if (!stat.isFile()) return sendJson(res, 404, { error: 'not_found' });
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  };
  if (ext === '.html') {
    headers['Content-Security-Policy'] = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'";
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

const ALLOWED_COVER_HOSTS = [
  'cdn-zlib.sk', 'z-library.sk', 'z-library.me', 'z-lib.sk', 'flibusta.is', 'flibusta.su', 'zlibcdn.com', 'cdn-zlib.com',
];

function coverAllowed(u) {
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  return ALLOWED_COVER_HOSTS.some((suffix) => host === suffix || host.endsWith('.' + suffix));
}

async function serveCover(res, url) {
  const raw = url.searchParams.get('url');
  if (!raw) throw new AppError('Не указана обложка', { code: 'bad_request', status: 400 });
  let u;
  try { u = new URL(raw); } catch { throw new AppError('Некорректная ссылка на обложку', { code: 'bad_request', status: 400 }); }
  if (!coverAllowed(u)) throw new AppError('Обложка с этого адреса не разрешена', { code: 'bad_request', status: 400 });
  let upstream;
  try {
    upstream = await fetchWithTimeout(u.href, { timeout: 15000, headers: { Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' } });
  } catch {
    throw new AppError('Не удалось загрузить обложку', { code: 'cover_failed', status: 502 });
  }
  const type = upstream.headers.get('content-type') || '';
  if (!upstream.ok || !type.startsWith('image/')) throw new AppError('Обложка недоступна', { code: 'cover_failed', status: 404 });
  const buf = await readBody(upstream, 6 * 1024 * 1024);
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': buf.length,
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buf);
}

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const p = url.pathname;
  const viewer = viewerOf(req);

  if (method === 'GET' && p === '/api/state') {
    return sendJson(res, 200, {
      settings: settingsFor(viewer),
      mailConfigured: smtpConfigured(),
      zlibraryConnected: Boolean(getSettings().zlibrary.userId && getSettings().zlibrary.userKey),
      jobs: listJobs().filter((job) => canSee(viewer, job)).slice(0, 12),
      history: getHistory().filter((entry) => canSee(viewer, entry)).slice(0, 12),
      now: Date.now(),
    });
  }

  if (method === 'POST' && p === '/api/search') {
    const body = await readJson(req);
    const q = String(body.q || '').trim();
    if (!q) throw new AppError('Введите название книги или автора', { code: 'bad_request', status: 400 });
    if (q.length > 200) throw new AppError('Слишком длинный запрос', { code: 'bad_request', status: 400 });
    const choice = ['auto', 'flibusta', 'zlibrary'].includes(body.source) ? body.source : 'auto';
    const source = choice === 'auto' ? (isCyrillicQuery(q) ? 'flibusta' : 'zlibrary') : choice;
    const results = source === 'flibusta' ? await searchFlibusta(q) : await searchZlibrary(q);
    return sendJson(res, 200, { source, query: q, results });
  }

  if (method === 'POST' && p === '/api/send') {
    const body = await readJson(req);
    const job = createJob({
      source: body.source,
      id: body.id != null ? String(body.id) : '',
      href: body.href,
      title: body.title,
      author: body.author,
      recipientKey: recipientFor(viewer, body.recipientKey),
    });
    return sendJson(res, 202, { job });
  }

  if (method === 'GET' && p.startsWith('/api/jobs/')) {
    const id = p.slice('/api/jobs/'.length);
    const job = getJob(id);
    if (!job || !canSee(viewer, job)) throw new AppError('Задача не найдена', { code: 'not_found', status: 404 });
    return sendJson(res, 200, { job });
  }

  if (method === 'GET' && p.startsWith('/api/history/') && p.endsWith('/file')) {
    const id = p.slice('/api/history/'.length, -'/file'.length);
    const found = findHistoryFile(id);
    if (!found || !canSee(viewer, found)) throw new AppError('Файл не найден', { code: 'not_found', status: 404 });
    const stat = fs.statSync(found.file);
    res.writeHead(200, {
      'Content-Type': 'application/epub+zip',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="book.epub"; filename*=UTF-8''${encodeURIComponent(found.filename)}`,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    return fs.createReadStream(found.file).pipe(res);
  }

  if (method === 'POST' && p === '/api/settings') {
    const body = await readJson(req);
    checkSettingsChange(viewer, body);
    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (typeof body.gmailUser === 'string' && !emailRe.test(body.gmailUser.trim())) {
      throw new AppError('Проверьте адрес Gmail — он выглядит некорректно.', { code: 'bad_request', status: 400 });
    }
    if (body.recipients && typeof body.recipients === 'object') {
      for (const key of RECIPIENT_KEYS) {
        const raw = body.recipients[key];
        const email = typeof raw === 'string' ? raw : raw?.email;
        if (typeof email === 'string' && email.trim() && !emailRe.test(email.trim())) {
          throw new AppError('Проверьте Kindle-адрес получателя — он выглядит некорректно.', { code: 'bad_request', status: 400 });
        }
      }
    }
    const patch = {};
    for (const key of ['gmailUser', 'senderName', 'recipients', 'zlibrary']) {
      if (body[key] !== undefined) patch[key] = body[key];
    }
    if (typeof body.gmailAppPassword === 'string' && body.gmailAppPassword.trim() !== '') patch.gmailAppPassword = body.gmailAppPassword;
    if (body.clearAppPassword === true) patch.clearAppPassword = true;
    updateSettings(patch);
    return sendJson(res, 200, { settings: settingsFor(viewer), mailConfigured: smtpConfigured() });
  }

  if (method === 'POST' && p === '/api/settings/test') {
    requireOwner(viewer);
    const result = await sendTestEmail();
    return sendJson(res, 200, { ok: true, messageId: result.messageId || '', file: result.file || null });
  }

  if (method === 'POST' && p === '/api/zlibrary/refresh') {
    requireOwner(viewer);
    const synced = syncZlibraryFromBrowsers();
    if (!synced) {
      throw new AppError(
        'В Zen нет входа в Z-Library. Откройте z-library.sk в Zen, войдите в аккаунт и попробуйте ещё раз.',
        { code: 'zlibrary_cookies_not_found', status: 400 },
      );
    }
    let loggedIn = false;
    try {
      loggedIn = await checkZlibrarySession();
    } catch {}
    if (!loggedIn) {
      throw new AppError(
        'Вход в Z-Library истёк. Откройте z-library.sk в Zen, войдите заново и попробуйте ещё раз.',
        { code: 'zlibrary_auth', status: 401 },
      );
    }
    return sendJson(res, 200, { ok: true, message: 'Сессия Z-Library обновлена из Zen' });
  }

  if (method === 'GET' && p === '/api/cover') {
    return serveCover(res, url);
  }

  throw new AppError('Неизвестный адрес API', { code: 'not_found', status: 404 });
}

async function handleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: 'bad_request' });
  }
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, url);
      return;
    }
    sendJson(res, 405, { error: 'method_not_allowed' });
  } catch (err) {
    if (res.headersSent) { try { res.end(); } catch {} return; }
    sendError(res, err);
  }
}

// One HTTP server per bind address (Node's listen() only binds the last address on a single server).
const servers = [];
for (const host of getBindHosts()) {
  const srv = http.createServer(handleRequest);
  servers.push(srv);
  srv.on('error', (err) => {
    console.error(`nastia-kindle: не удалось занять ${host}:${PORT} — ${err.message}`);
  });
  srv.listen(PORT, host, () => {
    console.log(`nastia-kindle: слушаю http://${host}:${PORT}`);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await closeBrowser(); } catch {}
  for (const srv of servers) { try { srv.close(); } catch {} }
  setTimeout(() => process.exit(0), 300).unref();
}
