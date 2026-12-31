import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HISTORY_FILE, LIBRARY_DIR, TMP_DIR, getSettings } from './config.js';
import { smtpConfigured, sendBookEmail } from './mailer.js';
import { resolveFlibusta, downloadFlibusta } from './sources/flibusta.js';
import { resolveZlibrary, downloadZlibrary } from './sources/zlibrary.js';
import { AppError, fileSize, safeFilename } from './util.js';

const jobs = new Map();
let history = loadHistory();

function loadHistory() {
  try {
    const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (Array.isArray(data)) return data;
  } catch {}
  return [];
}

function persistHistory() {
  const tmp = `${HISTORY_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(history.slice(0, 60), null, 2));
  fs.renameSync(tmp, HISTORY_FILE);
}

export function getHistory() {
  return history;
}

function touch(job, patch) {
  Object.assign(job, patch, { updatedAt: Date.now() });
}

function fail(job, err) {
  const message = err instanceof AppError ? err.message : 'Неожиданная ошибка. Попробуйте ещё раз.';
  const code = err?.code && typeof err.code === 'string' ? err.code : 'internal';
  const error = { code, message };
  if (err instanceof AppError && err.detail) error.detail = String(err.detail).slice(0, 1600);
  touch(job, { status: 'failed', stage: 'error', error, finishedAt: Date.now(), message });
  if (!(err instanceof AppError)) console.error(`[job ${job.id}]`, err);
  addHistoryEntry(job);
}

function addHistoryEntry(job) {
  const entry = {
    id: job.id,
    source: job.source,
    sourceId: job.sourceId,
    title: job.title || 'Книга',
    author: job.author || '',
    cover: job.cover || null,
    recipientKey: job.recipientKey,
    recipientLabel: job.recipientLabel,
    recipientEmail: job.recipientEmail,
    status: job.status,
    error: job.error?.message || null,
    originalFormat: job.originalFormat || null,
    filename: job.filename || null,
    size: job.size || null,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt || Date.now(),
  };
  history = [entry, ...history.filter((h) => h.id !== job.id)].slice(0, 60);
  try { persistHistory(); } catch (err) { console.error('history save failed', err); }
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    message: job.message || '',
    title: job.title || '',
    author: job.author || '',
    cover: job.cover || null,
    source: job.source,
    sourceId: job.sourceId,
    recipientKey: job.recipientKey,
    recipientLabel: job.recipientLabel,
    recipientEmail: job.recipientEmail,
    originalFormat: job.originalFormat || null,
    filename: job.filename || null,
    size: job.size || null,
    error: job.error || null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt || null,
  };
}

export function getJob(id) {
  const job = jobs.get(id);
  return job ? publicJob(job) : null;
}

export function listJobs() {
  return [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 12).map(publicJob);
}

export function createJob({ source, id, href, title, author, recipientKey }) {
  if (source !== 'flibusta' && source !== 'zlibrary') {
    throw new AppError('Неизвестный источник книги', { code: 'bad_request', status: 400 });
  }
  if (!id || typeof id !== 'string') throw new AppError('Не указана книга', { code: 'bad_request', status: 400 });
  if (source === 'flibusta' && !/^\d+$/.test(id)) throw new AppError('Некорректный идентификатор книги', { code: 'bad_request', status: 400 });
  if (source === 'zlibrary' && !/^[A-Za-z0-9]+$/.test(id)) throw new AppError('Некорректный идентификатор книги', { code: 'bad_request', status: 400 });
  if (source === 'zlibrary' && (typeof href !== 'string' || !href.startsWith('/book/'))) {
    throw new AppError('Не указана ссылка на книгу Z-Library', { code: 'bad_request', status: 400 });
  }

  if (!smtpConfigured()) {
    throw new AppError('Почта ещё не настроена: укажите Gmail и пароль приложения в настройках.', {
      code: 'mail_not_configured',
      status: 400,
    });
  }

  const settings = getSettings();
  const key = recipientKey && settings.recipients[recipientKey] ? recipientKey : settings.defaultRecipient;
  const recipient = settings.recipients[key];
  if (!recipient || !recipient.email) throw new AppError('Не указан получатель', { code: 'bad_request', status: 400 });

  const job = {
    id: crypto.randomBytes(8).toString('hex'),
    status: 'working',
    stage: 'resolve',
    message: 'Начинаем…',
    title: typeof title === 'string' ? title.slice(0, 300) : '',
    author: typeof author === 'string' ? author.slice(0, 300) : '',
    cover: null,
    source,
    sourceId: id,
    href: source === 'zlibrary' ? href : null,
    recipientKey: key,
    recipientLabel: recipient.label,
    recipientEmail: recipient.email,
    originalFormat: null,
    filename: null,
    size: null,
    error: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
  };
  jobs.set(job.id, job);
  // prune old in-memory jobs
  if (jobs.size > 80) {
    const old = [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt).slice(0, jobs.size - 60);
    for (const j of old) if (j.status === 'sent' || j.status === 'failed') jobs.delete(j.id);
  }

  runJob(job).catch((err) => {
    if (job.status !== 'failed') fail(job, err);
  });
  return publicJob(job);
}

async function runJob(job) {
  const workDir = fs.mkdtempSync(path.join(TMP_DIR, `${job.id}-`));
  try {
    touch(job, { stage: 'resolve', message: 'Открываем карточку книги…' });
    let book;
    let result;

    if (job.source === 'flibusta') {
      book = await resolveFlibusta(job.sourceId);
      touch(job, { title: book.title, author: book.author, cover: book.cover });
      touch(job, { stage: 'download', message: 'Скачиваем с Флибусты…' });
      result = await downloadFlibusta(book, {
        workDir,
        onStage: (stage, message) => touch(job, { stage, message }),
      });
    } else {
      book = await resolveZlibrary(job.href, job.sourceId);
      touch(job, { title: book.title, author: book.author, cover: book.cover });
      touch(job, { stage: 'download', message: 'Скачиваем с Z-Library…' });
      result = await downloadZlibrary(book, {
        workDir,
        onStage: (stage, message) => touch(job, { stage, message }),
      });
    }

    const title = book.title || job.title || 'Книга';
    const author = book.author || job.author || '';
    const base = safeFilename(author ? `${author} - ${title}` : title, { maxLength: 110 });
    const filename = `${base}.epub`;
    const libDir = path.join(LIBRARY_DIR, job.id);
    fs.mkdirSync(libDir, { recursive: true });
    const finalPath = path.join(libDir, filename);
    fs.copyFileSync(result.epubPath, finalPath);
    const size = fileSize(finalPath);

    touch(job, {
      title,
      author,
      originalFormat: result.originalFormat || null,
      filename,
      size,
      stage: 'send',
      message: 'Отправляем на Kindle…',
    });

    const info = await sendBookEmail({
      to: job.recipientEmail,
      title,
      author,
      filename,
      epubPath: finalPath,
    });

    touch(job, {
      status: 'sent',
      stage: 'done',
      message: 'Отправлено',
      finishedAt: Date.now(),
      messageId: info.messageId || '',
    });
    addHistoryEntry(job);
  } catch (err) {
    fail(job, err);
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

export function findHistoryFile(jobId) {
  if (!/^[a-f0-9]{16}$/.test(jobId)) return null;
  const entry = history.find((h) => h.id === jobId);
  if (!entry || !entry.filename) return null;
  const file = path.join(LIBRARY_DIR, jobId, entry.filename);
  if (!fs.existsSync(file)) return null;
  return { file, filename: entry.filename };
}
