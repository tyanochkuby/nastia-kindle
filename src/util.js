import { execFile } from 'node:child_process';
import fs from 'node:fs';

export const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

export class AppError extends Error {
  constructor(message, { code = 'error', status = 500, detail = null } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function run(cmd, args, { timeout = 120000, maxBuffer = 64 * 1024 * 1024, encoding = 'utf8', cwd } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer, encoding, cwd, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message || '').toString().trim().split('\n').slice(-4).join(' | ').slice(0, 600);
        const wrapped = new AppError(`Команда ${cmd} завершилась с ошибкой: ${detail || err.message}`, { code: 'command_failed', status: 500 });
        wrapped.cause = err;
        wrapped.stdout = stdout;
        wrapped.stderr = stderr;
        reject(wrapped);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export function decodeEntities(input = '') {
  const named = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»',
    mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”',
    copy: '©', reg: '®', trade: '™', bull: '•', middot: '·', shy: '',
  };
  return String(input).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === '#') {
      const num = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      if (Number.isFinite(num) && num > 0 && num <= 0x10ffff) {
        try { return String.fromCodePoint(num); } catch { return ''; }
      }
      return match;
    }
    const key = code.toLowerCase();
    return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : match;
  });
}

export function stripTags(html = '') {
  return decodeEntities(String(html).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

export function stripDiacriticsMarkers(text = '') {
  // zero-width chars and soft hyphens that pirate libraries sometimes inject into titles
  return String(text).replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '').replace(/\s+/g, ' ').trim();
}

export function safeFilename(name, { maxLength = 120 } = {}) {
  let clean = stripDiacriticsMarkers(String(name || 'book'))
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s*[.\s]+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  clean = clean.replace(/^\.+/, '').trim();
  if (!clean) clean = 'book';
  if (clean.length > maxLength) clean = clean.slice(0, maxLength).trim();
  return clean;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(bytes > 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

export async function fetchWithTimeout(url, { timeout = 30000, headers = {}, redirect = 'follow' } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    return await fetch(url, {
      redirect,
      signal: ctrl.signal,
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
        ...headers,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function readBody(res, maxBytes = 40 * 1024 * 1024) {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw new AppError('Файл слишком большой для отправки на Kindle', { code: 'too_large', status: 413 });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export function looksLikeHtml(buf) {
  if (!buf || buf.length === 0) return false;
  const head = buf.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<!doctype');
}

export function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

export function isCyrillicQuery(q) {
  return /[А-Яа-яЁё]/.test(q);
}
