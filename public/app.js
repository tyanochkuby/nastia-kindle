const $ = (selector) => document.querySelector(selector);
const SVG_NS = 'http://www.w3.org/2000/svg';

const FOUND_IN = { flibusta: 'Книги с Флибусты', zlibrary: 'Книги из Z-Library' };
const NOT_FOUND_IN = { flibusta: 'На Флибусте ничего не нашлось', zlibrary: 'В Z-Library ничего не нашлось' };
const OTHER_SOURCE = {
  flibusta: { source: 'zlibrary', label: 'Искать в Z-Library' },
  zlibrary: { source: 'flibusta', label: 'Искать на Флибусте' },
};
const DATIVE = { nastia: 'Насте', roman: 'Роману', elena: 'Елене' };
const GENITIVE = { nastia: 'Насти', roman: 'Романа', elena: 'Елены' };
const LANGUAGES = { ru: 'Русский', en: 'English', de: 'Deutsch', fr: 'Français', es: 'Español', it: 'Italiano', pl: 'Polski', uk: 'Українська' };
const STEPS = [
  { stage: 'resolve', title: 'Найти книгу' },
  { stage: 'download', title: 'Скачать файл' },
  { stage: 'convert', title: 'Подготовить для Kindle' },
  { stage: 'send', title: 'Отправить письмо' },
];
const SETTINGS_ERRORS = new Set(['mail_not_configured', 'smtp_auth', 'zlibrary_auth', 'zlibrary_cookies_not_found']);
const RESULTS_SHOWN = 8;
const RECENT_SHOWN = 5;
const SLOW_SEARCH_MS = 7000;
const POLL_MS = 900;

const state = { settings: null, mailConfigured: false, zlibraryConnected: false, history: [], recipientKey: null, searchId: 0 };

const els = {
  form: $('#searchForm'),
  input: $('#searchInput'),
  results: $('#resultsSection'),
  resultsTitle: $('#resultsTitle'),
  resultsBody: $('#resultsBody'),
  recent: $('#recentSection'),
  recentBody: $('#recentBody'),
  settingsBtn: $('#settingsBtn'),
  toast: $('#toast'),
  dialog: $('#dialog'),
};

/* ---------- DOM and API helpers ---------- */

/** Creates an element. `on*` props become listeners, `text` sets the content, null and false props are skipped. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat(2).filter(Boolean));
  return node;
}

function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function button(text, onClick, { primary = false } = {}) {
  return el('button', { class: `btn${primary ? ' btn-primary' : ''}`, type: 'button', onClick, text });
}

async function api(path, body) {
  const res = await fetch(path, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.message || 'Сервер не ответил. Попробуйте ещё раз.'), { code: data?.error });
  return data;
}

let toastTimer;
function toast(text) {
  els.toast.textContent = text;
  els.toast.classList.add('is-shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('is-shown'), 5000);
}

/* ---------- Book rows ---------- */

function cover(book) {
  const node = el('span', { class: 'cover' });
  if (book.cover) {
    const img = el('img', { src: `/api/cover?url=${encodeURIComponent(book.cover)}`, alt: '', loading: 'lazy' });
    img.addEventListener('error', () => img.remove());
    node.append(img);
  }
  return node;
}

/** Title, author and a line of short facts. Every book on the page is shown this way. */
function bookText(book, ...facts) {
  const shownFacts = facts.filter(Boolean);
  return el('span', { class: 'row-text' },
    el('span', { class: 'row-title', text: book.title }),
    book.author && el('span', { class: 'row-author', text: book.author }),
    shownFacts.length > 0 && el('span', { class: 'row-facts' }, shownFacts.map((fact) => (
      typeof fact === 'string' ? el('span', { text: fact }) : fact
    ))),
  );
}

function editionFacts(book) {
  return [book.extension?.toUpperCase(), book.year, LANGUAGES[book.language] || book.languageLabel];
}

/** Lists rows, holding back everything past `limit` until the user asks for more. */
function cappedRows(rows, limit) {
  const list = el('div', { class: 'rows' }, rows.slice(0, limit));
  if (rows.length <= limit) return [list];
  const more = button('Показать ещё', () => {
    more.remove();
    list.append(...rows.slice(limit));
    rows[limit].focus();
  });
  more.classList.add('more');
  return [list, more];
}

/* ---------- Search ---------- */

/** Mirrors the server's "auto" rule so the skeleton matches the results that will replace it. */
function expectedSource({ q, source }) {
  if (source !== 'auto') return source;
  return /[а-яё]/i.test(q) ? 'flibusta' : 'zlibrary';
}

function readUrl() {
  const params = new URLSearchParams(location.search);
  const source = params.get('source');
  return { q: (params.get('q') || '').trim(), source: source in FOUND_IN ? source : 'auto' };
}

function openSearch({ q, source }) {
  const params = new URLSearchParams({ q });
  if (source !== 'auto') params.set('source', source);
  const url = `/?${params}`;
  if (url !== location.pathname + location.search) history.pushState(null, '', url);
  showCurrentUrl();
  window.scrollTo(0, 0);
}

/** Renders whatever the URL describes: the search it names, or the home view. */
function showCurrentUrl() {
  const search = readUrl();
  els.input.value = search.q;
  els.form.elements.source.value = search.source;
  state.searchId += 1;
  els.results.hidden = !search.q;
  renderRecent();
  if (search.q) runSearch(search, state.searchId);
}

// Flibusta's result list has no covers or edition details, so its rows are text only.
function resultRow(book) {
  return el('button', { class: 'row', type: 'button', onClick: () => openConfirm(book) },
    book.source === 'zlibrary' && cover(book), bookText(book, ...editionFacts(book)), icon('next'));
}

function skeletonRow(detailed) {
  const line = (name) => el('span', { class: name, text: '-' });
  return el('div', { class: 'row skeleton', 'aria-hidden': 'true' },
    detailed && el('span', { class: 'cover' }),
    el('div', { class: 'row-text' }, line('row-title'), line('row-author'), detailed && line('row-facts')),
  );
}

async function runSearch(search, id) {
  const isCurrent = () => id === state.searchId;
  const expected = expectedSource(search);
  els.resultsTitle.textContent = 'Ищем…';
  els.resultsBody.replaceChildren(el('div', { class: 'rows' },
    Array.from({ length: RESULTS_SHOWN }, () => skeletonRow(expected === 'zlibrary'))));
  const slowTimer = setTimeout(() => {
    if (isCurrent()) els.resultsTitle.textContent = 'Ищем, это может занять минуту';
  }, SLOW_SEARCH_MS);

  try {
    const { source, results } = await api('/api/search', search);
    if (!isCurrent()) return;
    if (results.length) {
      els.resultsTitle.textContent = FOUND_IN[source];
      els.resultsBody.replaceChildren(...cappedRows(results.map(resultRow), RESULTS_SHOWN));
    } else {
      const other = OTHER_SOURCE[source];
      els.resultsTitle.textContent = NOT_FOUND_IN[source];
      els.resultsBody.replaceChildren(button(other.label, () => openSearch({ q: search.q, source: other.source })));
    }
  } catch (err) {
    if (!isCurrent()) return;
    els.resultsTitle.textContent = 'Не удалось выполнить поиск';
    els.resultsBody.replaceChildren(
      el('p', { class: 'message', role: 'alert', text: err.message }),
      isFixedInSettings(err)
        ? button('Открыть настройки', () => openSettings())
        : button('Повторить поиск', showCurrentUrl),
    );
  } finally {
    clearTimeout(slowTimer);
  }
}

/* ---------- Recent deliveries ---------- */

/** A delivered book downloads its EPUB; a failed one searches for the title again. */
function recentRow(entry) {
  if (entry.status === 'sent') {
    return el('a', { class: 'row', href: `/api/history/${entry.id}/file`, download: '', title: 'Скачать EPUB' },
      cover(entry), bookText(entry, isOwner() && entry.recipientLabel), icon('download'));
  }
  const searchAgain = () => openSearch({ q: entry.title, source: entry.source || 'auto' });
  return el('button', { class: 'row', type: 'button', title: `${entry.error || ''} Найти снова`.trim(), onClick: searchAgain },
    cover(entry), bookText(entry, isOwner() && entry.recipientLabel, el('span', { class: 'error', text: 'Не отправлено' })), icon('search'));
}

function renderRecent() {
  els.recent.hidden = Boolean(readUrl().q) || !state.history.length;
  els.recentBody.replaceChildren(...cappedRows(state.history.map(recentRow), RECENT_SHOWN));
}

function applySettings({ settings, mailConfigured }) {
  state.settings = settings;
  state.mailConfigured = mailConfigured;
  state.recipientKey ??= settings.viewer.key;
  const needsMail = settings.viewer.isOwner && !mailConfigured;
  els.settingsBtn.classList.toggle('has-alert', needsMail);
  els.settingsBtn.setAttribute('aria-label', !needsMail ? 'Настройки' : 'Настройки, почта не настроена');
}

const isOwner = () => Boolean(state.settings?.viewer.isOwner);
const isFixedInSettings = (error) => isOwner() && SETTINGS_ERRORS.has(error.code);

/** Names the recipient after a verb. Only the owner has a choice of recipients, so others get the verb alone. */
const withRecipient = (verb, key) => (isOwner() ? `${verb} ${DATIVE[key]}` : verb);

async function refreshState() {
  const data = await api('/api/state');
  applySettings(data);
  state.zlibraryConnected = data.zlibraryConnected;
  state.history = data.history;
  renderRecent();
}

/* ---------- Dialog ---------- */

/** Shows content in the page's only dialog, replacing whatever it held, so dialogs never stack. */
function showDialog(title, ...content) {
  els.dialog.replaceChildren(
    el('div', { class: 'dialog-head' },
      el('h2', { id: 'dialogTitle', text: title }),
      el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Закрыть', title: 'Закрыть', onClick: () => els.dialog.close() }, icon('close')),
    ),
    ...content.filter(Boolean),
  );
  if (!els.dialog.open) els.dialog.showModal();
}

function dialogBook(book) {
  return el('div', { class: 'dialog-book' }, book.cover && cover(book), bookText(book, ...editionFacts(book)));
}

/** Radio group of recipients, given as `[key, recipient]` pairs. */
function recipientChoices(recipients, selected, onSelect) {
  return el('fieldset', { class: 'choices', onChange: (e) => onSelect(e.target.value) },
    el('legend', { class: 'visually-hidden', text: 'Получатель' }),
    recipients.map(([key, r]) => el('label', { title: r.email },
      el('input', { type: 'radio', name: 'recipient', value: key, checked: key === selected }),
      el('span', { text: r.label }),
    )),
  );
}

/* ---------- Sending ---------- */

async function openConfirm(book) {
  if (!state.settings) {
    try { await refreshState(); } catch (err) { toast(err.message); return; }
  }
  const recipients = Object.entries(state.settings.recipients).filter(([, r]) => r.email);
  if (!recipients.length || (isOwner() && !state.mailConfigured)) {
    openSettings(isOwner() ? 'Чтобы отправлять книги, заполните почту и адреса Kindle.' : 'Чтобы отправлять книги, укажите адрес своего Kindle.');
    return;
  }
  if (!recipients.some(([key]) => key === state.recipientKey)) state.recipientKey = recipients[0][0];

  const send = button('', async () => {
    send.disabled = true;
    error.textContent = '';
    try {
      await sendBook(book, state.recipientKey);
    } catch (err) {
      error.textContent = err.message;
      send.disabled = false;
    }
  }, { primary: true });
  const error = el('p', { class: 'error', role: 'alert' });
  const labelSend = () => { send.textContent = withRecipient('Отправить', state.recipientKey); };
  labelSend();

  const choices = recipientChoices(recipients, state.recipientKey, (key) => { state.recipientKey = key; labelSend(); });

  showDialog('Отправить на Kindle', dialogBook(book), recipients.length > 1 && choices, error, el('div', { class: 'dialog-foot' }, send));
  send.focus();
}

async function sendBook(book, recipientKey) {
  const { source, id, href, title, author } = book;
  const { job } = await api('/api/send', { source, id, href, title, author, recipientKey });
  trackJob(job, book);
}

/** Follows a job to the end. The dialog mirrors it while open; a toast reports the outcome if it was closed. */
async function trackJob(job, book) {
  let stepIndex = 0;
  let shown = '';
  const view = el('div');
  const isWatching = () => els.dialog.open && els.dialog.contains(view);

  const render = () => {
    stepIndex = Math.max(stepIndex, STEPS.findIndex((step) => step.stage === job.stage));
    const key = `${job.status} ${stepIndex}`;
    if (key === shown) return;
    shown = key;
    $('#dialogTitle').textContent = jobTitle(job);
    view.replaceChildren(...jobView(job, stepIndex, book));
  };

  showDialog(jobTitle(job), dialogBook(book), view);
  render();

  while (job.status === 'working') {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    job = await api(`/api/jobs/${job.id}`).then((data) => data.job, (err) => (
      err.code === 'not_found' ? { ...job, status: 'failed', error: { message: 'Сервер перезапустился. Отправьте книгу ещё раз.' } } : job
    ));
    if (isWatching()) render();
  }
  if (!isWatching()) toast(job.status === 'sent' ? `${jobTitle(job)}: «${book.title}»` : `Не отправлено: «${book.title}»`);
  refreshState().catch(() => {});
}

function jobTitle(job) {
  if (job.status === 'failed') return 'Не удалось отправить';
  return withRecipient(job.status === 'sent' ? 'Отправлено' : 'Отправляем', job.recipientKey);
}

/** Steps while sending; on failure, the failed step and its reason take the place of the list. */
function jobView(job, stepIndex, book) {
  const stepState = (i) => {
    if (job.status === 'sent' || i < stepIndex) return 'is-done';
    if (i > stepIndex) return '';
    return job.status === 'failed' ? 'is-failed' : 'is-active';
  };
  const marks = { 'is-done': 'check', 'is-failed': 'close' };
  const steps = STEPS.map((step, i) => {
    const status = stepState(i);
    return el('li', { class: `step ${status}` }, el('span', { class: 'step-mark' }, marks[status] && icon(marks[status])), step.title);
  });
  const failed = job.status === 'failed';
  return [
    el('ol', { class: 'steps' }, failed ? steps[stepIndex] : steps, failed && el('li', { role: 'alert', text: job.error.message })),
    el('div', { class: 'dialog-foot' }, jobAction(job, book)),
  ];
}

function jobAction(job, book) {
  if (job.status !== 'failed') return button('Закрыть', () => els.dialog.close());
  if (isFixedInSettings(job.error)) return button('Открыть настройки', () => openSettings(), { primary: true });
  const retry = button('Отправить ещё раз', async () => {
    retry.disabled = true;
    try {
      await sendBook(book, job.recipientKey);
    } catch (err) {
      retry.disabled = false;
      toast(err.message);
    }
  }, { primary: true });
  return retry;
}

/* ---------- Settings ---------- */

/** A labelled input. `tip` adds a "?" explanation and `link` an action at the end of the label line. */
function field(label, input, { tip, link } = {}) {
  return el('div', { class: 'tip' },
    el('div', { class: 'field-head' }, el('label', { for: input.id, text: label }), tip && tipFor(label, tip), link),
    input,
  );
}

function tipFor(label, text) {
  return [
    el('button', { class: 'tip-btn', type: 'button', 'aria-label': `${label}: ${text}`, text: '?' }),
    el('span', { class: 'tip-text', 'aria-hidden': 'true', text }),
  ];
}

async function openSettings(message = '') {
  if (!state.settings) {
    try { await refreshState(); } catch (err) { toast(err.message); return; }
  }
  const s = state.settings;
  const emailInput = (id, value) => el('input', { id, type: 'email', value, placeholder: 'name@kindle.com' });
  const gmail = el('input', { id: 'setGmail', type: 'email', value: s.gmailUser, placeholder: 'name@gmail.com', autocomplete: 'email' });
  const password = el('input', { id: 'setPass', type: 'password', autocomplete: 'new-password' });
  const kindles = Object.entries(s.recipients).map(([key, r]) => [key, emailInput(`kindle-${key}`, r.email)]);
  const mailStatus = el('p', { role: 'status' });
  const zlibraryStatus = el('p', { role: 'status' });
  const saveStatus = el('p', { role: 'status' });

  const say = (node, text, kind = '') => { node.textContent = text; node.className = kind; };
  const showSavedPassword = () => { password.value = ''; password.placeholder = state.settings.hasAppPassword ? 'Сохранён' : ''; };
  showSavedPassword();
  if (!state.zlibraryConnected) say(zlibraryStatus, 'Вход не выполнен', 'error');

  const save = async () => {
    applySettings(await api('/api/settings', {
      ...(isOwner() && { gmailUser: gmail.value.trim() || undefined, gmailAppPassword: password.value.trim() || undefined }),
      recipients: Object.fromEntries(kindles.map(([key, input]) => [key, { email: input.value.trim() }])),
    }));
    showSavedPassword();
  };

  /** Runs a button's request with the button disabled and the outcome written to `status`. */
  const action = (status, pending, run) => async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    say(status, pending);
    try {
      say(status, await run(), 'ok');
    } catch (err) {
      say(status, err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  };

  const testMail = action(mailStatus, 'Отправляем…', async () => {
    await save();
    await api('/api/settings/test', {});
    return `Письмо отправлено на ${state.settings.gmailUser}`;
  });
  const refreshZlibrary = action(zlibraryStatus, 'Проверяем вход…', async () => {
    await api('/api/zlibrary/refresh', {});
    state.zlibraryConnected = true;
    return 'Вход обновлён';
  });
  const saveAll = action(saveStatus, 'Сохраняем…', async () => {
    await save();
    if (saveStatus.isConnected) els.dialog.close();
    toast('Настройки сохранены');
    return '';
  });

  showDialog('Настройки',
    message && el('p', { class: 'message', text: message }),
    isOwner() && el('div', { class: 'group' },
      field('Gmail', gmail),
      field('Пароль приложения', password, {
        link: el('a', { href: 'https://myaccount.google.com/apppasswords', target: '_blank', rel: 'noopener noreferrer', text: 'Создать пароль' }),
        tip: 'Отдельный пароль, который выдаёт Google. Обычный пароль от почты не подойдёт.',
      }),
      button('Отправить тестовое письмо', testMail),
      mailStatus,
    ),
    el('div', { class: 'group' },
      kindles.map(([key, input], i) => field(isOwner() ? `Kindle ${GENITIVE[key]}` : 'Адрес Kindle', input, i === 0 && {
        tip: `Добавьте ${s.gmailUser || 'Gmail отправителя'} в список разрешённых отправителей на Amazon, иначе Kindle не примет книгу.`,
      })),
    ),
    isOwner() && el('div', { class: 'group' },
      el('div', { class: 'tip' },
        el('div', { class: 'field-head' }, 'Z-Library',
          tipFor('Z-Library', 'Вход берётся из браузера Zen на компьютере с сайтом. Если он истёк, войдите в Z-Library в Zen и обновите вход здесь.')),
      ),
      button('Обновить вход', refreshZlibrary),
      zlibraryStatus,
    ),
    el('div', { class: 'dialog-foot is-sticky' }, saveStatus, button('Сохранить настройки', saveAll, { primary: true })),
  );
}

/* ---------- Start ---------- */

els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = els.input.value.trim();
  if (!q) { els.input.focus(); return; }
  els.input.blur();
  openSearch({ q, source: els.form.elements.source.value });
});
els.form.addEventListener('change', (e) => {
  if (e.target.name === 'source' && readUrl().q) openSearch({ q: els.input.value.trim() || readUrl().q, source: e.target.value });
});
els.settingsBtn.addEventListener('click', () => openSettings());
els.dialog.addEventListener('mousedown', (e) => {
  const box = els.dialog.getBoundingClientRect();
  const inside = e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom;
  if (e.target === els.dialog && !inside) els.dialog.close();
});
window.addEventListener('popstate', () => { els.dialog.close(); showCurrentUrl(); });

showCurrentUrl();
refreshState().catch((err) => toast(err.message));
