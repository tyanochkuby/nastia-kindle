import fs from 'node:fs';
import { AppError, fileSize, run } from './util.js';

const EBOOK_CONVERT = process.env.EBOOK_CONVERT || '/usr/bin/ebook-convert';

export async function verifyEpub(file) {
  try {
    if (!file || fileSize(file) < 500) return false;
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(2);
    fs.readSync(fd, head, 0, 2, 0);
    fs.closeSync(fd);
    if (head[0] !== 0x50 || head[1] !== 0x4b) return false; // ZIP magic
    const { stdout } = await run('unzip', ['-p', file, 'mimetype'], { timeout: 20000, encoding: 'utf8' });
    return stdout.trim() === 'application/epub+zip';
  } catch {
    return false;
  }
}

export async function convertToEpub(inputFile, outputFile, { title = '', author = '', language = '' } = {}) {
  try { fs.rmSync(outputFile, { force: true }); } catch {}
  const baseArgs = [inputFile, outputFile];
  const metaArgs = [];
  if (title) metaArgs.push('--title', String(title).slice(0, 400));
  if (author) metaArgs.push('--authors', String(author).slice(0, 400));
  if (language && /^[a-z]{2,3}$/i.test(language)) metaArgs.push('--language', language);

  try {
    await run(EBOOK_CONVERT, [...baseArgs, ...metaArgs], { timeout: 300000 });
  } catch (err) {
    // Retry once without metadata overrides — some exotic inputs choke on them.
    try { fs.rmSync(outputFile, { force: true }); } catch {}
    try {
      await run(EBOOK_CONVERT, baseArgs, { timeout: 300000 });
    } catch (err2) {
      throw new AppError('Не удалось подготовить файл для Kindle. Попробуйте другое издание.', {
        code: 'conversion_failed',
        status: 500,
        detail: String(err2?.message || '').replace(/\s+/g, ' ').slice(0, 1200),
      });
    }
  }
  if (!(await verifyEpub(outputFile))) {
    throw new AppError('Не удалось подготовить файл для Kindle. Попробуйте другое издание.', { code: 'conversion_failed', status: 500 });
  }
  return outputFile;
}
