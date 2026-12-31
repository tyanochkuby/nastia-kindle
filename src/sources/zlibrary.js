import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '../util.js';
import { getZlibraryContext } from '../browser.js';
import { verifyEpub, convertToEpub } from '../convert.js';

export const ZLIB_BASE = 'https://z-library.sk';

function headerLooksLoggedOut(text = '') {
  return /^\s*(log\s*in|sign\s*in|войти)\s*$/im.test(text) && !/log\s*out|выход/i.test(text);
}

async function isLoggedIn(page) {
  return page.evaluate(() => {
    const links = [...document.querySelectorAll('a')].filter((a) => {
      const style = window.getComputedStyle(a);
      return a.offsetParent !== null && style.visibility !== 'hidden' && style.display !== 'none';
    });
    const login = links.some((a) => /^\s*(log\s*in|sign\s*in|войти)\s*$/i.test((a.textContent || '').trim()));
    const logout = links.some((a) => /^\s*(log\s*out|sign\s*out|выход)\s*$/i.test((a.textContent || '').trim()) || /\/logout/i.test(a.getAttribute('href') || ''));
    return logout || !login;
  }).catch(() => true);
}

function authError() {
  return new AppError(
    'Сессия Z-Library не активна. Войдите в Z-Library в браузере Zen и нажмите «Обновить сессию» в настройках.',
    { code: 'zlibrary_auth', status: 401 },
  );
}

/** Opens the Z-Library home page and reports whether the imported session is logged in. */
export async function checkZlibrarySession() {
  const ctx = await getZlibraryContext();
  const page = await ctx.newPage();
  try {
    await page.goto(`${ZLIB_BASE}/`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(2200);
    return await isLoggedIn(page);
  } finally {
    await page.close().catch(() => {});
  }
}

function normalizeCover(url) {
  if (!url) return null;
  url = String(url).trim();
  if (!url || url.startsWith('data:')) return null;
  if (url.startsWith('//')) url = 'https:' + url;
  if (url.startsWith('/')) url = ZLIB_BASE + url;
  return /^https?:\/\//.test(url) ? url : null;
}

function languageCode(lang) {
  const l = String(lang || '').toLowerCase();
  if (l.startsWith('russ') || l === 'ru') return 'ru';
  if (l.startsWith('engl') || l === 'en') return 'en';
  if (l.startsWith('germ') || l === 'de') return 'de';
  if (l.startsWith('french') || l === 'fr') return 'fr';
  if (l.startsWith('span') || l === 'es') return 'es';
  if (l.startsWith('ital') || l === 'it') return 'it';
  if (l.startsWith('polis') || l.startsWith('polish') || l === 'pl') return 'pl';
  if (l.startsWith('ukrain') || l === 'uk') return 'uk';
  return '';
}

export async function searchZlibrary(query) {
  const ctx = await getZlibraryContext();
  const page = await ctx.newPage();
  try {
    let resp;
    try {
      resp = await page.goto(`${ZLIB_BASE}/s/${encodeURIComponent(query)}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch {
      throw new AppError('Z-Library не отвечает. Попробуйте ещё раз чуть позже.', { code: 'zlibrary_unreachable', status: 502 });
    }
    await page.waitForSelector('z-bookcard', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(900);

    const loggedIn = await isLoggedIn(page);
    const items = await page.evaluate(() =>
      Array.from(document.querySelectorAll('z-bookcard')).map((el) => {
        const attr = (n) => el.getAttribute(n) || '';
        const txt = (sel) => (el.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim();
        const img = el.querySelector('img');
        return {
          id: attr('id') || attr('book_id'),
          href: attr('href'),
          download: attr('download'),
          title: txt('[slot="title"]'),
          author: txt('[slot="author"]'),
          year: attr('year'),
          language: attr('language'),
          extension: attr('extension'),
          filesize: attr('filesize'),
          publisher: attr('publisher'),
          rating: attr('rating'),
          cover: img?.getAttribute('data-src') || img?.getAttribute('src') || '',
        };
      }),
    );

    if (items.length === 0 && !loggedIn) throw authError();

    const seen = new Set();
    const results = [];
    for (const it of items) {
      if (!it.id || !it.href || !it.title) continue;
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      results.push({
        source: 'zlibrary',
        id: it.id,
        href: it.href,
        title: it.title,
        author: it.author,
        language: languageCode(it.language) || it.language || '',
        languageLabel: it.language || '',
        extension: (it.extension || '').toLowerCase() || null,
        filesize: it.filesize || null,
        year: it.year || null,
        publisher: it.publisher || null,
        rating: it.rating || null,
        cover: normalizeCover(it.cover),
      });
      if (results.length >= 30) break;
    }
    if (results.length === 0 && resp && resp.status() >= 500) {
      throw new AppError('Z-Library временно недоступна. Попробуйте ещё раз.', { code: 'zlibrary_unreachable', status: 502 });
    }
    return results;
  } finally {
    await page.close().catch(() => {});
  }
}

function normalizeBookHref(href, id) {
  if (typeof href !== 'string' || !href) throw new AppError('Не указана ссылка на книгу', { code: 'bad_request', status: 400 });
  let u;
  try {
    u = new URL(href, ZLIB_BASE);
  } catch {
    throw new AppError('Некорректная ссылка на книгу', { code: 'bad_request', status: 400 });
  }
  const host = u.hostname.toLowerCase();
  if (!(host === 'z-library.sk' || host.endsWith('.z-library.sk'))) {
    throw new AppError('Ссылка ведёт не на Z-Library', { code: 'bad_request', status: 400 });
  }
  if (!u.pathname.startsWith('/book/')) throw new AppError('Некорректная ссылка на книгу', { code: 'bad_request', status: 400 });
  return u.href;
}

export async function resolveZlibrary(href, id) {
  const ctx = await getZlibraryContext();
  const url = normalizeBookHref(href, id);
  const page = await ctx.newPage();
  try {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch {
      throw new AppError('Z-Library не отвечает. Попробуйте ещё раз чуть позже.', { code: 'zlibrary_unreachable', status: 502 });
    }
    await page.waitForSelector('.book-title, .dlButton.addDownloadedBook', { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(600);

    const data = await page.evaluate(() => {
      const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
      const title = clean(document.querySelector('.book-title')?.textContent);
      const authors = [...document.querySelectorAll('.authors a')].map((a) => clean(a.textContent)).filter(Boolean);
      const coverImg = document.querySelector('.details-book-cover-container img') || document.querySelector('z-cover img');
      const cover = coverImg?.getAttribute('src') || coverImg?.getAttribute('data-src') || '';
      const links = [...document.querySelectorAll('a.dlButton.addDownloadedBook')].map((a) => {
        let href = a.getAttribute('href') || '';
        try { href = new URL(href, location.origin).pathname + new URL(href, location.origin).search; } catch {}
        return { href, text: clean(a.innerText) };
      }).filter((l) => l.href.startsWith('/dl/'));
      return { title, authors, cover, links };
    });

    const loggedIn = await isLoggedIn(page);
    if (!data.title) throw new AppError('Книга не найдена на Z-Library', { code: 'not_found', status: 404 });
    if (data.links.length === 0) {
      if (!loggedIn) throw authError();
      throw new AppError('У этой книги на Z-Library нет доступных файлов для скачивания', { code: 'no_files', status: 422 });
    }

    const links = data.links.map((l) => {
      const m = l.text.match(/^([A-Za-z0-9]+)\s*,\s*(.+)$/);
      const ext = (m ? m[1] : '').toLowerCase();
      const size = m ? m[2] : '';
      const formatExt = /^(epub|fb2|mobi|azw3|pdf|djvu|txt|rtf|doc|docx|html|zip)$/i.test(ext) ? ext : '';
      return { href: l.href, text: l.text, ext: formatExt, size };
    });

    return {
      source: 'zlibrary',
      id: String(id || ''),
      url,
      title: data.title,
      author: data.authors.join(', '),
      cover: normalizeCover(data.cover),
      links,
    };
  } finally {
    await page.close().catch(() => {});
  }
}

const FORMAT_PRIORITY = ['epub', 'fb2', 'mobi', 'azw3', 'docx', 'doc', 'rtf', 'txt', 'html', 'pdf', 'djvu'];

export function chooseZlibraryLink(links) {
  if (!links.length) return null;
  const score = (l) => {
    const i = FORMAT_PRIORITY.indexOf(l.ext);
    return i < 0 ? 99 : i;
  };
  return [...links].sort((a, b) => score(a) - score(b))[0];
}

async function downloadLink(ctx, href, destDir) {
  const page = await ctx.newPage();
  try {
    const downloadPromise = page.waitForEvent('download', { timeout: 150000 });
    // Navigating to /dl/... starts a download; Playwright may reject the navigation.
    page.goto(new URL(href, ZLIB_BASE).href, { waitUntil: 'commit', timeout: 45000 }).catch(() => {});
    let download;
    try {
      download = await downloadPromise;
    } catch {
      const text = await page.locator('body').innerText().catch(() => '');
      const snippet = text.replace(/\s+/g, ' ').slice(0, 240);
      if (/limit|лимит|premium|premium/i.test(snippet)) {
        throw new AppError('Z-Library не дала скачать файл: похоже, достигнут дневной лимит загрузок аккаунта.', { code: 'zlibrary_limit', status: 429 });
      }
      if (headerLooksLoggedOut(snippet)) throw authError();
      throw new AppError(`Z-Library не начала скачивание${snippet ? `: ${snippet}` : ''}`, { code: 'zlibrary_download_failed', status: 502 });
    }
    const failure = await download.failure();
    if (failure) throw new AppError(`Z-Library прервала скачивание (${failure})`, { code: 'zlibrary_download_failed', status: 502 });
    const suggested = download.suggestedFilename() || 'book';
    let ext = path.extname(suggested).slice(1).toLowerCase();
    if (!/^[a-z0-9]{2,5}$/.test(ext)) ext = 'bin';
    const dir = fs.mkdtempSync(path.join(destDir, 'dl-'));
    const file = path.join(dir, `book.${ext}`);
    await download.saveAs(file);
    const size = fs.statSync(file).size;
    if (size < 2000) throw new AppError('Z-Library отдала пустой или слишком маленький файл', { code: 'zlibrary_download_failed', status: 502 });
    return { file, ext, suggested, size };
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Downloads the best available file for a resolved Z-Library book and returns an EPUB path.
 */
export async function downloadZlibrary(book, { workDir, onStage = () => {} }) {
  const ctx = await getZlibraryContext();
  const link = chooseZlibraryLink(book.links);
  if (!link) throw new AppError('У книги нет доступных форматов', { code: 'no_files', status: 422 });

  const { file, ext, suggested } = await downloadLink(ctx, link.href, workDir);
  const outEpub = path.join(workDir, 'book.epub');

  if (ext === 'epub') {
    if (await verifyEpub(file)) {
      fs.copyFileSync(file, outEpub);
      return { epubPath: outEpub, originalFormat: 'epub', downloadName: suggested };
    }
    // Wrong extension or malformed file — let Calibre try to sniff it.
  }

  onStage('convert', ext === 'pdf'
    ? 'Конвертируем PDF в EPUB — это может занять минуту…'
    : 'Конвертируем книгу в EPUB (Calibre)…');
  const language = /[А-Яа-яЁё]/.test(book.title || '') ? 'ru' : 'en';
  await convertToEpub(file, outEpub, { title: book.title, author: book.author, language });
  return { epubPath: outEpub, originalFormat: ext, downloadName: suggested };
}
