import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { PROFILE_DIR, getSettings, updateSettings } from './config.js';
import { AppError, BROWSER_UA, sleep } from './util.js';

const CHROMIUM = process.env.CHROMIUM_PATH || '/usr/bin/chromium';

let context = null;
let launching = null;

/** One shared headless Chromium with a persistent profile (keeps DiamWall/Cloudflare clearance). */
export async function getBrowserContext() {
  if (context) {
    try {
      if (context.browser()?.isConnected()) return context;
    } catch {}
    try { await context.close(); } catch {}
    context = null;
  }
  if (!launching) {
    launching = (async () => {
      const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
        executablePath: CHROMIUM,
        headless: true,
        viewport: { width: 1366, height: 900 },
        locale: 'en-US',
        userAgent: BROWSER_UA,
        acceptDownloads: true,
        args: [
          '--no-sandbox',
          '--disable-blink-features=AutomationControlled',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
        ],
      });
      ctx.setDefaultTimeout(45000);
      ctx.on('close', () => { if (context === ctx) context = null; });
      return ctx;
    })();
  }
  try {
    context = await launching;
  } finally {
    launching = null;
  }
  return context;
}

export async function closeBrowser() {
  if (context) {
    try { await context.close(); } catch {}
    context = null;
  }
}

const ZLIB_COOKIE_DOMAINS = ['.z-library.sk', '.z-lib.sk', '.z-library.im', '.z-lib.fm', '.z-library.me'];

export async function applyZlibraryCookies(ctx) {
  let s = getSettings();
  if (!s.zlibrary.userId || !s.zlibrary.userKey) {
    try { syncZlibraryFromBrowsers(); s = getSettings(); } catch {}
  }
  if (!s.zlibrary.userId || !s.zlibrary.userKey) return false;
  const cookies = [];
  for (const domain of ZLIB_COOKIE_DOMAINS) {
    cookies.push(
      { name: 'remix_userid', value: String(s.zlibrary.userId), domain, path: '/', httpOnly: false, secure: true, sameSite: 'Lax' },
      { name: 'remix_userkey', value: String(s.zlibrary.userKey), domain, path: '/', httpOnly: false, secure: true, sameSite: 'Lax' },
    );
  }
  await ctx.addCookies(cookies);
  return true;
}

/**
 * Copies Z-Library session cookies out of the user's Zen (or Firefox) profile.
 * Mirrors the skill behaviour: reuse the browser session that's already logged in.
 */
export function syncZlibraryFromBrowsers() {
  const home = os.homedir();
  const candidates = [];
  for (const dir of [path.join(home, '.config', 'zen'), path.join(home, '.mozilla', 'firefox')]) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const db = path.join(dir, entry.name, 'cookies.sqlite');
      if (fs.existsSync(db)) candidates.push(db);
    }
  }

  for (const db of candidates) {
    let tmpDir = null;
    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cookies-'));
      const copy = path.join(tmpDir, 'cookies.sqlite');
      fs.copyFileSync(db, copy);
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(db + suffix)) {
          try { fs.copyFileSync(db + suffix, copy + suffix); } catch {}
        }
      }
      const conn = new DatabaseSync(copy, { readOnly: true });
      let rows = [];
      try {
        rows = conn.prepare(
          "SELECT host, name, value, lastAccessed FROM moz_cookies WHERE name IN ('remix_userkey','remix_userid') AND host LIKE '%z-library%' ORDER BY lastAccessed DESC"
        ).all();
      } finally {
        conn.close();
      }
      const byHost = new Map();
      for (const r of rows) {
        if (!r.value) continue;
        const entry = byHost.get(r.host) || {};
        if (r.name === 'remix_userkey' && !entry.userKey) entry.userKey = r.value;
        if (r.name === 'remix_userid' && !entry.userId) entry.userId = r.value;
        byHost.set(r.host, entry);
      }
      for (const [host, entry] of byHost) {
        if (entry.userId && entry.userKey) {
          updateSettings({ zlibrary: { userId: entry.userId, userKey: entry.userKey } });
          return { userId: entry.userId, userKey: entry.userKey, host, source: db };
        }
      }
    } catch {
      // locked or unreadable profile — try the next one
    } finally {
      if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
    }
  }
  return null;
}

/** Makes sure the Z-Library context has a session; throws a friendly auth error otherwise. */
export async function getZlibraryContext() {
  const ctx = await getBrowserContext();
  const hasCookies = await applyZlibraryCookies(ctx);
  if (!hasCookies) {
    throw new AppError(
      'Нет сессии Z-Library. Откройте Z-Library в Zen и войдите в аккаунт, затем нажмите «Обновить сессию» в настройках.',
      { code: 'zlibrary_auth', status: 401 },
    );
  }
  return ctx;
}

export async function withRetry(fn, { attempts = 2, delayMs = 800 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await sleep(delayMs);
    }
  }
  throw lastErr;
}
