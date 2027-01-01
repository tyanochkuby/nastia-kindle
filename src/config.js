import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
export const TMP_DIR = path.join(DATA_DIR, 'tmp');
export const LIBRARY_DIR = path.join(DATA_DIR, 'library');
export const PROFILE_DIR = path.join(DATA_DIR, 'chromium-profile');
export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
export const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
export const OUTBOX_DIR = path.join(DATA_DIR, 'outbox');
export const PUBLIC_DIR = path.join(ROOT, 'public');

export const PORT = Number(process.env.PORT || 8787);

for (const dir of [DATA_DIR, TMP_DIR, LIBRARY_DIR, PROFILE_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

/** The person who runs the site and may see and change everything. */
export const OWNER_KEY = 'roman';

// `login` is the email a person signs in with on the public site.
const DEFAULTS = {
  gmailUser: '',
  gmailAppPassword: '',
  senderName: 'Настина книжная полка',
  recipients: {
    nastia: { label: 'Настя', email: '', login: '' },
    roman: { label: 'Роман', email: '', login: '' },
    elena: { label: 'Елена', email: '', login: '' },
  },
  // Session cookies for Z-Library, synced from the browser profile (or edited in settings).
  zlibrary: { userId: '', userKey: '' },
};

export const RECIPIENT_KEYS = Object.keys(DEFAULTS.recipients);

function mergeSettings(raw) {
  const out = structuredClone(DEFAULTS);
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.gmailUser === 'string') out.gmailUser = raw.gmailUser;
  if (typeof raw.gmailAppPassword === 'string') out.gmailAppPassword = raw.gmailAppPassword;
  if (typeof raw.senderName === 'string') out.senderName = raw.senderName;
  if (raw.recipients && typeof raw.recipients === 'object') {
    for (const key of RECIPIENT_KEYS) {
      const r = raw.recipients[key];
      for (const field of ['email', 'login']) {
        if (typeof r?.[field] === 'string') out.recipients[key][field] = r[field].trim();
      }
    }
  }
  if (raw.zlibrary && typeof raw.zlibrary === 'object') {
    if (typeof raw.zlibrary.userId === 'string') out.zlibrary.userId = raw.zlibrary.userId;
    if (typeof raw.zlibrary.userKey === 'string') out.zlibrary.userKey = raw.zlibrary.userKey;
  }
  return out;
}

function readSettings() {
  try {
    return mergeSettings(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')));
  } catch {
    return mergeSettings(null);
  }
}

let current = readSettings();

export function getSettings() {
  return current;
}

function writeSettings() {
  const tmp = `${SETTINGS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS_FILE);
  try { fs.chmodSync(SETTINGS_FILE, 0o600); } catch {}
}

export function updateSettings(patch) {
  if (!patch || typeof patch !== 'object') return current;
  const next = structuredClone(current);
  if (typeof patch.gmailUser === 'string' && patch.gmailUser.trim()) next.gmailUser = patch.gmailUser.trim();
  if (typeof patch.gmailAppPassword === 'string') next.gmailAppPassword = patch.gmailAppPassword.replace(/\s+/g, '');
  if (typeof patch.clearAppPassword === 'boolean' && patch.clearAppPassword) next.gmailAppPassword = '';
  if (typeof patch.senderName === 'string' && patch.senderName.trim()) next.senderName = patch.senderName.trim().slice(0, 80);
  if (patch.recipients && typeof patch.recipients === 'object') {
    for (const key of RECIPIENT_KEYS) {
      const { email = patch.recipients[key], login } = patch.recipients[key] ?? {};
      if (typeof email === 'string' && email.trim()) next.recipients[key].email = email.trim();
      if (typeof login === 'string') next.recipients[key].login = login.trim();
    }
  }
  if (patch.zlibrary && typeof patch.zlibrary === 'object') {
    for (const k of ['userId', 'userKey']) {
      if (typeof patch.zlibrary[k] === 'string') next.zlibrary[k] = patch.zlibrary[k].trim();
    }
  }
  current = next;
  writeSettings();
  return current;
}

export function publicSettings() {
  const s = current;
  return {
    gmailUser: s.gmailUser,
    hasAppPassword: Boolean(s.gmailAppPassword),
    senderName: s.senderName,
    recipients: Object.fromEntries(Object.entries(s.recipients).map(([key, { label, email }]) => [key, { label, email }])),
    zlibrarySession: Boolean(s.zlibrary.userId && s.zlibrary.userKey),
  };
}

export function mailConfigured() {
  return Boolean(current.gmailUser && current.gmailAppPassword);
}

/**
 * Hosts the server listens on. Loopback only by default — remote access goes through
 * HTTPS via `tailscale serve` (https://<machine>.<tailnet>.ts.net → http://127.0.0.1:PORT).
 * Override with HOSTS=... (e.g. HOSTS=127.0.0.1,100.x.y.z or HOSTS=0.0.0.0 on a VM).
 */
export function getBindHosts() {
  if (process.env.HOSTS) {
    return process.env.HOSTS.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return ['127.0.0.1'];
}
