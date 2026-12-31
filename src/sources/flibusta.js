import fs from 'node:fs';
import path from 'node:path';
import { AppError, BROWSER_UA, decodeEntities, fetchWithTimeout, fileSize, looksLikeHtml, readBody, run, stripDiacriticsMarkers, stripTags } from '../util.js';
import { verifyEpub, convertToEpub } from '../convert.js';

export const FLIBUSTA_BASE = 'https://flibusta.is';

async function fetchText(url, timeout = 30000) {
  let res;
  try {
    res = await fetchWithTimeout(url, { timeout });
  } catch (err) {
    throw new AppError('Флибуста не отвечает. Попробуйте ещё раз чуть позже.', { code: 'flibusta_unreachable', status: 502 });
  }
  if (!res.ok) {
    throw new AppError(`Флибуста ответила ошибкой ${res.status}. Попробуйте ещё раз.`, { code: 'flibusta_http', status: 502 });
  }
  return await res.text();
}

export async function searchFlibusta(query) {
  const url = `${FLIBUSTA_BASE}/booksearch?ask=${encodeURIComponent(query)}`;
  // Uncached searches on Flibusta can take 20–40 s before the first result is cached.
  const html = await fetchText(url, 60000);
  const marker = html.indexOf('Найденные книги');
  if (marker < 0) return [];
  const rest = html.slice(marker);
  const ulStart = rest.indexOf('<ul>');
  if (ulStart < 0) return [];
  const ulEnd = rest.indexOf('</ul>', ulStart);
  const list = rest.slice(ulStart + 4, ulEnd < 0 ? undefined : ulEnd);

  const results = [];
  const seen = new Set();
  for (const li of list.split('<li>').slice(1)) {
    const m = li.match(/^\s*<a href="\/b\/(\d+)[^"]*">([\s\S]*?)<\/a>([\s\S]*)$/);
    if (!m) continue;
    const id = m[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const title = stripDiacriticsMarkers(stripTags(m[2]));
    if (!title) continue;
    const authors = [...m[3].matchAll(/<a href="\/a\/\d+">([\s\S]*?)<\/a>/g)].map((a) => stripTags(a[1])).filter(Boolean);
    results.push({
      source: 'flibusta',
      id,
      href: `/b/${id}`,
      url: `${FLIBUSTA_BASE}/b/${id}`,
      title,
      author: authors.join(', '),
      language: 'ru',
      extension: null,
      filesize: null,
      year: null,
      cover: null,
    });
    if (results.length >= 30) break;
  }
  return results;
}

export async function resolveFlibusta(id) {
  if (!/^\d+$/.test(String(id))) throw new AppError('Некорректный идентификатор книги', { code: 'bad_id', status: 400 });
  const html = await fetchText(`${FLIBUSTA_BASE}/b/${id}`, 30000);

  const h1 = html.match(/<h1 class="title">([\s\S]*?)<\/h1>/);
  let title = h1 ? stripTags(h1[1]) : '';
  title = title.replace(/\s*\((?:fb2|epub|mobi|pdf|djvu(?:\.txt)?|docx?|rtf|txt|html?|zip)\)\s*$/i, '').trim();

  const afterH1 = h1 ? html.slice((h1.index || 0) + h1[0].length, (h1.index || 0) + h1[0].length + 2500) : html;
  const authorMatch = afterH1.match(/<a href="\/a\/\d+">([\s\S]*?)<\/a>/);
  const author = authorMatch ? stripTags(authorMatch[1]) : '';

  const coverMatch = html.match(/<img[^>]+src="(\/i\/[^"]+?(?:cover|\.jpg)[^"]*)"/i) || html.match(/<img[^>]+src="([^"]+cover[^"]*)"/i);
  const cover = coverMatch ? new URL(decodeEntities(coverMatch[1]), FLIBUSTA_BASE).href : null;

  const formats = new Set();
  const re = new RegExp(`/b/${id}/(epub|fb2|mobi|pdf|djvu\\.txt|docx?|rtf|txt|html?)\\b`, 'gi');
  for (const m of html.matchAll(re)) formats.add(m[1].toLowerCase());

  const yearMatch = html.match(/издание\s+(\d{4})\s+г\./);
  const year = yearMatch ? yearMatch[1] : null;

  return { source: 'flibusta', id: String(id), title: title || `Книга #${id}`, author, cover, formats: [...formats], year };
}

async function tryFetchBook(url, timeout) {
  let res;
  try {
    res = await fetchWithTimeout(url, { timeout, headers: { Referer: `${FLIBUSTA_BASE}/` } });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const buf = await readBody(res);
  if (buf.length < 2000) return null;
  if (looksLikeHtml(buf)) return null;
  return buf;
}

async function extractFb2(zipOrXmlFile, outFile) {
  const buf = fs.readFileSync(zipOrXmlFile);
  if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
    const { stdout: list } = await run('unzip', ['-Z1', zipOrXmlFile], { timeout: 30000 });
    const entries = list.split('\n').map((s) => s.trim()).filter(Boolean);
    const fb2Entry = entries.find((e) => /\.fb2$/i.test(e)) || entries.find((e) => /\.xml$/i.test(e));
    if (!fb2Entry) throw new AppError('В архиве Флибусты не нашёлся FB2-файл', { code: 'flibusta_archive', status: 502 });
    const { stdout } = await run('unzip', ['-p', zipOrXmlFile, fb2Entry], { timeout: 30000, encoding: 'buffer', maxBuffer: 200 * 1024 * 1024 });
    fs.writeFileSync(outFile, stdout);
    return;
  }
  fs.copyFileSync(zipOrXmlFile, outFile);
}

/**
 * Downloads a Flibusta book and returns a verified EPUB path.
 * Tries native EPUB first, then FB2/MOBI converted with Calibre.
 */
export async function downloadFlibusta(book, { workDir, onStage = () => {} }) {
  const id = String(book.id);
  const formats = new Set(book.formats || []);
  const rawDir = path.join(workDir, 'raw');
  fs.mkdirSync(rawDir, { recursive: true });

  const order = [];
  if (formats.size === 0 || formats.has('epub')) order.push('epub');
  if (formats.size === 0 || formats.has('fb2')) order.push('fb2');
  if (formats.size === 0 || formats.has('mobi')) order.push('mobi');

  const errors = [];
  const outEpub = path.join(workDir, 'book.epub');

  for (const fmt of order) {
    const url = `${FLIBUSTA_BASE}/b/${id}/${fmt}`;
    let buf;
    try {
      buf = await tryFetchBook(url, fmt === 'epub' ? 60000 : 60000);
    } catch (err) {
      errors.push(`${fmt}: ${err.message}`);
      buf = null;
    }
    if (!buf) {
      errors.push(`${fmt}: сервер не отдал файл`);
      continue;
    }

    const rawFile = path.join(rawDir, `book.${fmt}`);
    fs.writeFileSync(rawFile, buf);

    if (fmt === 'epub') {
      try {
        if (await verifyEpub(rawFile)) {
          fs.copyFileSync(rawFile, outEpub);
          return { epubPath: outEpub, originalFormat: 'epub' };
        }
        errors.push('epub: файл не похож на EPUB');
      } catch (err) {
        errors.push(`epub: ${err.message}`);
      }
      continue;
    }

    try {
      onStage('convert', 'Конвертируем книгу в EPUB (Calibre)…');
      if (fmt === 'fb2') {
        const fb2File = path.join(rawDir, 'book.fb2');
        await extractFb2(rawFile, fb2File);
        await convertToEpub(fb2File, outEpub, { title: book.title, author: book.author, language: 'ru' });
      } else {
        await convertToEpub(rawFile, outEpub, { title: book.title, author: book.author, language: 'ru' });
      }
      if (await verifyEpub(outEpub)) return { epubPath: outEpub, originalFormat: fmt };
      errors.push(`${fmt}: после конвертации не получился EPUB`);
    } catch (err) {
      errors.push(`${fmt}: ${err.message}`);
    }
  }

  throw new AppError('Не удалось скачать книгу с Флибусты. Возможно, файл недоступен или в нестандартном формате — попробуйте другое издание из результатов поиска.', {
    code: 'flibusta_download_failed',
    status: 502,
    detail: errors.join('; ').slice(0, 1500),
  });
}
