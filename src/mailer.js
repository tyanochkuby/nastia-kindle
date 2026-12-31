import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { OUTBOX_DIR, getSettings, mailConfigured } from './config.js';
import { AppError } from './util.js';

export function smtpConfigured() {
  if (process.env.MAIL_MODE === 'file') return true;
  return mailConfigured();
}

function makeTransport() {
  const s = getSettings();
  return nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: s.gmailUser, pass: s.gmailAppPassword },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 90000,
  });
}

async function deliver(mail) {
  if (process.env.MAIL_MODE === 'file') {
    fs.mkdirSync(OUTBOX_DIR, { recursive: true });
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    const info = await transport.sendMail(mail);
    const file = path.join(OUTBOX_DIR, `${Date.now()}-${Math.random().toString(36).slice(2, 7)}.eml`);
    fs.writeFileSync(file, info.message);
    return { messageId: info.messageId, file };
  }
  const transport = makeTransport();
  try {
    const info = await transport.sendMail(mail);
    return { messageId: info.messageId, response: info.response };
  } catch (err) {
    const code = err.code || '';
    if (code === 'EAUTH' || /535|Username and Password not accepted|Invalid login/i.test(err.message || '')) {
      throw new AppError(
        'Gmail не принял логин или пароль приложения. Проверьте адрес Gmail и пароль приложения (обычный пароль Google не подходит).',
        { code: 'smtp_auth', status: 400 },
      );
    }
    if (code === 'ECONNECTION' || code === 'ETIMEDOUT' || code === 'ESOCKET' || code === 'EDNS') {
      throw new AppError('Не удалось подключиться к Gmail. Попробуйте ещё раз.', { code: 'smtp_unreachable', status: 502, detail: err.message });
    }
    throw new AppError(`Gmail не отправил письмо: ${err.message}`, { code: 'smtp_error', status: 502 });
  } finally {
    try { transport.close(); } catch {}
  }
}

export async function sendBookEmail({ to, title, author, filename, epubPath }) {
  if (!smtpConfigured()) {
    throw new AppError('Почта ещё не настроена: укажите Gmail и пароль приложения в настройках.', {
      code: 'mail_not_configured',
      status: 400,
    });
  }
  const s = getSettings();
  const size = fs.statSync(epubPath).size;
  if (size > 22 * 1024 * 1024) {
    throw new AppError('EPUB больше 22 МБ — Gmail вряд ли пропустит такое вложение. Книга сохранена, но не отправлена.', {
      code: 'too_large',
      status: 413,
    });
  }
  const subject = [title, author].filter(Boolean).join(' — ').slice(0, 180);
  const text = [
    'Книга для Kindle',
    '',
    title || 'Без названия',
    author ? `Автор: ${author}` : '',
    '',
    'Формат: EPUB',
    'Отправлено с «Настиной книжной полки».',
  ].filter((line) => line !== undefined).join('\n').replace(/\n{3,}/g, '\n\n');

  return deliver({
    from: { name: s.senderName || 'Настина книжная полка', address: s.gmailUser },
    to,
    subject,
    text,
    attachments: [{ filename, path: epubPath, contentType: 'application/epub+zip' }],
  });
}

export async function sendTestEmail() {
  if (!smtpConfigured()) {
    throw new AppError('Сначала укажите Gmail и пароль приложения.', { code: 'mail_not_configured', status: 400 });
  }
  const s = getSettings();
  return deliver({
    from: { name: s.senderName || 'Настина книжная полка', address: s.gmailUser },
    to: s.gmailUser,
    subject: 'Проверка настроек · Настина книжная полка',
    text: 'Всё работает: письма с книгами будут уходить на Kindle.\n\nЭто тестовое письмо на ваш Gmail.',
  });
}
