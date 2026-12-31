/* Настина полка — frontend */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const SVG_NS = 'http://www.w3.org/2000/svg';

const SOURCE_NAMES = { flibusta: 'Флибуста', zlibrary: 'Z-Library' };
const DATIVE = { nastia: 'Насте', roman: 'Роману' };
const LANG_LABELS = { ru: 'русский', en: 'English', de: 'Deutsch', fr: 'Français', es: 'Español', it: 'Italiano', pl: 'Polski', uk: 'Українська' };
const STAGES = ['resolve', 'download', 'convert', 'send'];
const STEPS = [
  { key: 'resolve', title: 'Находим книгу', desc: 'Открываем карточку в источнике' },
  { key: 'download', title: 'Скачиваем файл', desc: 'Забираем книгу из библиотеки' },
  { key: 'convert', title: 'Готовим EPUB', desc: 'Конвертируем через Calibre, если нужно' },
  { key: 'send', title: 'Отправляем на Kindle', desc: '' },
];

const state = {
  settings: null,
  mailConfigured: false,
  zlibraryConnected: false,
  history: [],
  source: 'auto',
  query: '',
  searched: false,
  results: [],
  resultSource: null,
  searchToken: 0,
  recipientKey: null,
  activeModal: null,
  tracker: null,
  pollToken: null,
  recentTimer: null,
};

const els = {
  searchForm: $('#searchForm'),
  searchInput: $('#searchInput'),
  searchBtn: $('#searchBtn'),
  sourceSwitch: $('#sourceSwitch'),
  sourceHint: $('#sourceHint'),
  searchError: $('#searchError'),
  resultsSection: $('#resultsSection'),
  resultsSub: $('#resultsSub'),
  resultsSourceBadge: $('#resultsSourceBadge'),
  resultsGrid: $('#resultsGrid'),
  resultsEmpty: $('#resultsEmpty'),
  resultsEmptyText: $('#resultsEmptyText'),
  recentSection: $('#recentSection'),
  recentList: $('#recentList'),
  settingsBtn: $('#settingsBtn'),
  toast: $('#toast'),
  modalRoot: $('#modalRoot'),
};

/* ---------- tiny DOM helpers ---------- */
function iconEl(name, cls = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  const id = String(name).startsWith('i-') ? String(name) : `i-${name}`;
  use.setAttribute('href', `#${id}`);
  svg.appendChild(use);
  return svg;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false || child === '') continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
function setChildren(node, ...children) { clear(node); for (const c of children.flat()) if (c) node.append(c); }

function iconButton(name, label, onClick, cls = 'icon-btn') {
  return el('button', { class: cls, type: 'button', 'aria-label': label, title: label, onClick }, iconEl(name));
}

function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function dative(key, label) { return DATIVE[key] || label || 'Kindle'; }

function toast(msg, type = 'ok') {
  els.toast.textContent = msg;
  els.toast.className = `toast is-show${type === 'error' ? ' is-error' : ''}`;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => els.toast.classList.remove('is-show'), 3800);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(data?.message || `Ошибка ${res.status}`);
    err.code = data?.error || 'error';
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------- covers ---------- */
function coverUrl(url) { return `/api/cover?url=${encodeURIComponent(url)}`; }

function genCover(item) {
  const title = item.title || 'Книга';
  const author = item.author || '';
  const palette = `p${hashString(title + author) % 7}`;
  return el('div', { class: `cover-gen ${palette}`, 'aria-hidden': 'true' },
    el('div', { class: 'cover-gen-title', text: title }),
    el('div', { class: 'cover-gen-author', text: author }),
  );
}

function coverNode(item, cls = 'cover') {
  const wrap = el('div', { class: cls });
  // The typographic cover sits underneath and doubles as the loading placeholder.
  wrap.append(genCover(item));
  if (item.cover && typeof item.cover === 'string' && /^https:\/\//.test(item.cover)) {
    const img = el('img', { class: 'cover-img', src: coverUrl(item.cover), alt: '', loading: 'lazy', decoding: 'async' });
    img.addEventListener('load', () => wrap.classList.add('has-img'), { once: true });
    img.addEventListener('error', () => img.remove(), { once: true });
    wrap.append(img);
  }
  return wrap;
}

/* ---------- search ---------- */
function updateSourceHint() {
  const hints = {
    auto: 'Авто: русские запросы ищутся на Флибусте, остальные — в Z-Library',
    flibusta: 'Флибуста: русские книги и переводы',
    zlibrary: 'Z-Library: книги на всех языках',
  };
  els.sourceHint.textContent = hints[state.source];
}

function renderSkeleton() {
  els.resultsSection.hidden = false;
  els.resultsSub.textContent = 'Ищем…';
  els.resultsSourceBadge.hidden = true;
  els.resultsEmpty.hidden = true;
  els.resultsGrid.hidden = false;
  const cards = Array.from({ length: 6 }, () => el('div', { class: 'book-card skeleton', 'aria-hidden': 'true' },
    el('div', { class: 'sk sk-cover' }),
    el('div', { class: 'book-body' },
      el('div', { class: 'sk sk-line lg' }),
      el('div', { class: 'sk sk-line md' }),
      el('div', { class: 'sk sk-line sm' }),
    ),
  ));
  setChildren(els.resultsGrid, ...cards);
}

function plural(n, forms) {
  const n10 = n % 10, n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return forms[0];
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
  return forms[2];
}

function chipsFor(item) {
  const chips = [];
  if (item.extension) chips.push(el('span', { class: 'chip chip-ext', text: item.extension }));
  if (item.year) chips.push(el('span', { class: 'chip', text: item.year }));
  if (item.language) {
    const label = LANG_LABELS[item.language] || item.languageLabel || item.language;
    if (label && label.length <= 18) chips.push(el('span', { class: 'chip', text: label }));
  }
  if (item.filesize) chips.push(el('span', { class: 'chip', text: item.filesize }));
  else if (item.rating) chips.push(el('span', { class: 'chip', text: `★ ${item.rating}` }));
  return el('div', { class: 'book-chips' }, chips);
}

function bookCard(item, index) {
  const sendBtn = el('button', { class: 'send-btn', type: 'button', 'aria-label': `Отправить «${item.title}» на Kindle`, onClick: (e) => { e.stopPropagation(); openConfirm(item); } },
    iconEl('i-send'), el('span', { text: 'Отправить' }),
  );
  const card = el('article', { class: 'book-card', style: `animation-delay:${Math.min(index, 8) * 28}ms` },
    coverNode(item),
    el('div', { class: 'book-body' },
      el('h3', { class: 'book-title', text: item.title }),
      item.author ? el('p', { class: 'book-author', text: item.author }) : null,
      chipsFor(item),
      el('div', { class: 'book-foot' },
        el('span', { class: 'book-source', text: SOURCE_NAMES[item.source] || item.source }),
        sendBtn,
      ),
    ),
  );
  card.addEventListener('click', () => openConfirm(item));
  return card;
}

function renderResults() {
  els.resultsSection.hidden = false;
  const sourceName = SOURCE_NAMES[state.resultSource] || 'библиотеке';
  els.resultsSourceBadge.hidden = false;
  els.resultsSourceBadge.textContent = sourceName;
  if (!state.results.length) {
    els.resultsSub.textContent = `По запросу «${state.query}»`;
    els.resultsGrid.hidden = true;
    els.resultsEmpty.hidden = false;
    els.resultsEmptyText.textContent = `На «${sourceName}» ничего не нашлось. Попробуйте изменить запрос или переключить источник поиска.`;
    return;
  }
  els.resultsEmpty.hidden = true;
  els.resultsGrid.hidden = false;
  const n = state.results.length;
  els.resultsSub.textContent = `${n} ${plural(n, ['книга', 'книги', 'книг'])} · ${sourceName}`;
  setChildren(els.resultsGrid, ...state.results.map((item, i) => bookCard(item, i)));
}

function showSearchError(err) {
  clear(els.searchError);
  const body = el('div', { class: 'search-error-body' },
    el('strong', { text: 'Не получилось найти книгу' }),
    el('span', { text: err.message || 'Попробуйте ещё раз.' }),
  );
  if (err.code === 'zlibrary_auth' || err.code === 'zlibrary_cookies_not_found') {
    body.append(el('button', { class: 'btn btn-primary', type: 'button', onClick: () => openSettings({ message: err.message }) }, 'Открыть настройки'));
  }
  els.searchError.append(iconEl('i-alert'), body);
  els.searchError.hidden = false;
}

async function runSearch(q, { scroll = false } = {}) {
  const query = String(q ?? els.searchInput.value).trim();
  if (!query) { els.searchInput.focus(); return; }
  state.query = query;
  state.searched = true;
  state.results = [];
  state.resultSource = null;
  els.searchError.hidden = true;
  els.resultsSection.hidden = false;
  renderSkeleton();

  const token = ++state.searchToken;
  els.searchBtn.disabled = true;
  clearTimeout(state.slowHintTimer);
  state.slowHintTimer = setTimeout(() => {
    if (token === state.searchToken) els.resultsSub.textContent = 'Источник отвечает не сразу — ещё немного терпения…';
  }, 7000);
  try {
    const data = await api('/api/search', { method: 'POST', body: { q: query, source: state.source } });
    if (token !== state.searchToken) return;
    state.results = data.results || [];
    state.resultSource = data.source;
    renderResults();
    if (scroll) els.resultsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    if (token !== state.searchToken) return;
    state.results = [];
    state.resultSource = null;
    els.resultsSection.hidden = true;
    showSearchError(err);
  } finally {
    clearTimeout(state.slowHintTimer);
    if (token === state.searchToken) els.searchBtn.disabled = false;
  }
}

/* ---------- recent sent ---------- */
function shortError(text, max = 150) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > max * 0.6 ? lastSpace : max).replace(/[.,;:\s]+$/, '')}…`;
}

function formatWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((dayStart(now) - dayStart(d)) / 86400000);
  if (diffDays === 0) return `сегодня, ${time}`;
  if (diffDays === 1) return `вчера, ${time}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })}, ${time}`;
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
}

function recentItem(entry) {
  const ok = entry.status === 'sent';
  const right = el('div', { class: 'recent-right' });
  const tag = ok
    ? el('span', { class: 'status-tag ok', title: 'Отправлено на Kindle' }, iconEl('i-check'), el('span', { class: 'tag-text', text: 'на Kindle' }))
    : el('span', { class: 'status-tag fail', title: entry.error || 'Ошибка отправки' }, iconEl('i-alert'), el('span', { class: 'tag-text', text: 'ошибка' }));
  right.append(tag);
  if (ok) {
    right.append(el('a', { class: 'icon-btn small', href: `/api/history/${entry.id}/file`, download: '', title: 'Скачать EPUB', 'aria-label': 'Скачать EPUB' }, iconEl('i-download')));
  }
  const failText = !ok && entry.error ? shortError(entry.error, 80) : '';
  const sub = el('p', { class: 'recent-sub', title: failText ? entry.error : '' },
    `${dative(entry.recipientKey, entry.recipientLabel)} · ${formatWhen(entry.finishedAt || entry.createdAt)}`,
    entry.author ? ` · ${entry.author}` : '',
    failText ? el('span', { class: 'fail-text', text: ` · ${failText}` }) : null,
  );
  return el('div', { class: 'recent-item' },
    el('div', { class: 'recent-cover' }, coverNode(entry)),
    el('div', { class: 'recent-info' },
      el('p', { class: 'recent-title', text: entry.title || 'Книга' }),
      sub,
    ),
    right,
  );
}

function renderRecent() {
  const hist = (state.history || []).slice(0, 6);
  els.recentSection.hidden = hist.length === 0;
  setChildren(els.recentList, ...hist.map(recentItem));
}

async function refreshState() {
  try {
    const data = await api('/api/state');
    state.settings = data.settings;
    state.mailConfigured = Boolean(data.mailConfigured);
    state.zlibraryConnected = Boolean(data.zlibraryConnected);
    state.history = data.history || [];
    renderRecent();
    if (state.settings && !state.recipientKey) state.recipientKey = state.settings.defaultRecipient;
    els.settingsBtn.classList.toggle('has-alert', !state.mailConfigured);
  } catch {
    // state will refresh again later; keep the page usable
  }
}

/* ---------- modal infrastructure ---------- */
function openModal(content, { wide = false, mode = 'generic', jobId = null, dismissible = true, onClose = null } = {}) {
  closeModal({ silent: true });
  const dialog = el('div', { class: `dialog${wide ? ' wide' : ''}`, role: 'dialog', 'aria-modal': 'true' }, content);
  const overlay = el('div', { class: 'overlay' }, dialog);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay && state.activeModal?.dismissible !== false) closeModal(); });
  els.modalRoot.replaceChildren(overlay);
  document.body.classList.add('modal-open');
  const prevFocus = document.activeElement;
  state.activeModal = { overlay, dialog, mode, jobId, dismissible, onClose, prevFocus };
  return state.activeModal;
}

function closeModal({ silent = false } = {}) {
  const m = state.activeModal;
  if (!m) return;
  state.activeModal = null;
  document.body.classList.remove('modal-open');
  m.overlay.remove();
  if (!silent && typeof m.onClose === 'function') {
    try { m.onClose(); } catch {}
  }
  try { m.prevFocus?.focus?.({ preventScroll: true }); } catch {}
}

function modalCloseButton() {
  return iconButton('i-close', 'Закрыть', () => closeModal(), 'dialog-close');
}

/* ---------- confirm + sending ---------- */
function openConfirm(item) {
  if (!state.settings) { toast('Загружаем настройки…', 'error'); refreshState(); return; }
  const recipients = state.settings.recipients;
  const usable = Object.entries(recipients).filter(([, r]) => r && r.email);
  if (!usable.length) {
    openSettings({ message: 'Сначала укажите Gmail, пароль приложения и Kindle-адреса получателей.' });
    return;
  }
  if (!state.recipientKey || !usable.some(([key]) => key === state.recipientKey)) {
    state.recipientKey = usable.some(([key]) => key === state.settings.defaultRecipient)
      ? state.settings.defaultRecipient
      : usable[0][0];
  }

  const pills = el('div', { class: 'recipient-pills', role: 'radiogroup', 'aria-label': 'Получатель' });
  for (const [key, r] of usable) {
    const input = el('input', { type: 'radio', name: 'recipient', value: key });
    input.checked = key === state.recipientKey;
    input.addEventListener('change', () => {
      if (input.checked) { state.recipientKey = key; updateSendLabel(); }
    });
    pills.append(el('label', { class: 'recipient-pill' }, input, el('span', {}, r.label, el('small', { text: r.email }))));
  }

  const confirmSpan = el('span', {});
  const confirmBtn = el('button', { class: 'btn btn-primary', type: 'button', id: 'confirmSendBtn', onClick: () => submitSend(item) }, iconEl('i-send'), confirmSpan);
  function updateSendLabel() {
    const r = recipients[state.recipientKey];
    confirmSpan.textContent = `Отправить ${dative(state.recipientKey, r?.label)} на Kindle`;
  }
  updateSendLabel();

  const content = el('div', {},
    modalCloseButton(),
    el('p', { class: 'dialog-eyebrow', text: 'Отправка на Kindle' }),
    el('div', { class: 'confirm-book' },
      coverNode(item),
      el('div', { class: 'confirm-info' },
        el('h3', { text: item.title }),
        item.author ? el('p', { class: 'confirm-author', text: item.author }) : null,
        chipsFor(item),
      ),
    ),
    el('div', { class: 'divider' }),
    el('span', { class: 'field-label', text: 'Кому отправить' }),
    pills,
    el('p', { class: 'note' }, iconEl('i-info'),
      el('span', { text: 'Книга уйдёт вложением в письме с вашего Gmail. Если она не в EPUB, мы бережно сконвертируем её через Calibre.' }),
    ),
    el('div', { class: 'dialog-actions' },
      el('button', { class: 'btn btn-ghost', type: 'button', onClick: () => closeModal() }, 'Отмена'),
      confirmBtn,
    ),
  );

  openModal(content, { mode: 'confirm' });
  requestAnimationFrame(() => confirmBtn.focus({ preventScroll: true }));
}

async function submitSend(item, recipientKey = state.recipientKey) {
  const btn = $('#confirmSendBtn');
  if (btn) btn.disabled = true;
  try {
    const res = await api('/api/send', {
      method: 'POST',
      body: { source: item.source, id: item.id, href: item.href, title: item.title, author: item.author, recipientKey },
    });
    startTracking(res.job, item);
  } catch (err) {
    if (btn) btn.disabled = false;
    if (err.code === 'mail_not_configured') {
      closeModal();
      openSettings({ message: 'Чтобы отправлять книги, укажите Gmail и пароль приложения.' });
      return;
    }
    toast(err.message || 'Не удалось отправить книгу', 'error');
  }
}

/* ---------- progress tracking ---------- */
function stageIndex(stage) { return STAGES.indexOf(stage); }

function startTracking(job, item) {
  const tracker = { id: job.id, job, item, lastIndex: Math.max(0, stageIndex(job.stage)), resultShown: false, ui: null };
  state.tracker = tracker;
  const m = state.activeModal;
  if (m) {
    m.mode = 'progress';
    m.jobId = job.id;
    showProgress(tracker);
  } else {
    const content = el('div', {});
    openModal(content, { mode: 'progress', jobId: job.id });
    showProgress(tracker);
  }
  const token = Symbol();
  state.pollToken = token;

  const tick = async () => {
    if (state.pollToken !== token) return;
    let data;
    try {
      data = await api(`/api/jobs/${job.id}`);
    } catch {
      if (state.pollToken === token) setTimeout(tick, 1500);
      return;
    }
    if (state.pollToken !== token) return;
    const j = data.job;
    tracker.job = j;
    const idx = stageIndex(j.stage);
    if (j.status === 'working' && idx >= 0) tracker.lastIndex = Math.max(tracker.lastIndex, idx);
    const m2 = state.activeModal;
    const showing = m2 && m2.mode === 'progress' && m2.jobId === j.id;
    if (j.status === 'working') {
      if (showing) showProgress(tracker);
      setTimeout(tick, 900);
      return;
    }
    if (j.status === 'sent') {
      tracker.lastIndex = 4;
      if (showing) showProgress(tracker);
      refreshState();
      toast(`«${j.title || item.title}» отправлена ${dative(j.recipientKey, j.recipientLabel)} на Kindle`);
      return;
    }
    if (j.status === 'failed') {
      if (showing) showProgress(tracker);
      refreshState();
      if (!showing) toast(`Не удалось отправить «${j.title || item.title}»: ${j.error?.message || 'ошибка'}`, 'error');
      return;
    }
    setTimeout(tick, 900);
  };
  setTimeout(tick, 650);
}

function buildProgressUI(tracker, dialog) {
  const root = el('div', { class: 'progress-root' });
  const coverWrap = el('div', { class: 'progress-cover' }, coverNode(tracker.item));
  const titleEl = el('h3', { text: tracker.job.title || tracker.item.title || 'Книга' });
  const authorEl = el('p', { text: tracker.job.author || tracker.item.author || '' });
  const head = el('div', { class: 'progress-head' }, coverWrap, titleEl, authorEl);

  const stepEls = STEPS.map((step) => {
    const desc = el('div', { class: 'step-desc', text: step.desc });
    const icon = el('span', { class: 'step-icon' }, iconEl('i-check'), iconEl('i-alert'));
    const li = el('li', { class: 'step is-pending' }, icon, el('div', { class: 'step-text' }, el('div', { class: 'step-title', text: step.title }), desc));
    return { li, desc };
  });
  const steps = el('ol', { class: 'steps' }, ...stepEls.map((s) => s.li));
  const message = el('p', { class: 'progress-message', text: tracker.job.message || '' });

  root.append(modalCloseButton(), head, steps, message);
  dialog.replaceChildren(root);
  tracker.ui = { root, stepEls, message, titleEl, authorEl };
}

function updateProgressUI(tracker) {
  const ui = tracker.ui;
  if (!ui) return;
  const j = tracker.job;
  const failed = j.status === 'failed';
  const doneAll = j.status === 'sent';
  const last = doneAll ? STEPS.length : tracker.lastIndex;

  ui.titleEl.textContent = j.title || tracker.item.title || 'Книга';
  ui.authorEl.textContent = j.author || tracker.item.author || '';
  ui.authorEl.hidden = !ui.authorEl.textContent;

  STEPS.forEach((step, i) => {
    const { li, desc } = ui.stepEls[i];
    let cls = 'step ';
    if (doneAll || i < last) cls += 'is-done';
    else if (failed && i === last) cls += 'is-error';
    else if (!failed && i === last) cls += 'is-active';
    else cls += 'is-pending';
    li.className = cls;
  });

  const convertDesc = ui.stepEls[2].desc;
  if (j.originalFormat && j.originalFormat !== 'epub') convertDesc.textContent = `Конвертируем ${String(j.originalFormat).toUpperCase()} → EPUB (Calibre)`;
  else if (j.originalFormat === 'epub') convertDesc.textContent = 'Книга уже в EPUB — конвертация не нужна';
  else convertDesc.textContent = STEPS[2].desc;

  const sendDesc = ui.stepEls[3].desc;
  sendDesc.textContent = `${dative(j.recipientKey, j.recipientLabel)} · ${j.recipientEmail}`;
  ui.message.textContent = j.status === 'working' ? (j.message || '') : '';
}

function showProgress(tracker) {
  const m = state.activeModal;
  if (!m) return;
  m.mode = 'progress';
  m.jobId = tracker.id;
  const j = tracker.job;
  if (j.status === 'sent' || j.status === 'failed') {
    if (!tracker.resultShown || !m.dialog.querySelector('.result-state')) {
      tracker.resultShown = true;
      m.dialog.replaceChildren(buildResultNode(tracker));
    }
    return;
  }
  if (!tracker.ui || !m.dialog.contains(tracker.ui.root)) buildProgressUI(tracker, m.dialog);
  updateProgressUI(tracker);
}

function buildResultNode(tracker) {
  const j = tracker.job;
  const item = tracker.item;
  if (j.status === 'sent') {
    const againBtn = el('button', { class: 'btn btn-primary', type: 'button', onClick: () => { closeModal(); setTimeout(() => els.searchInput.focus({ preventScroll: true }), 80); } }, 'Ещё книгу');
    return el('div', { class: 'result-state' },
      modalCloseButton(),
      el('div', { class: 'result-mark ok' }, iconEl('i-check')),
      el('h3', { text: `Отправлено ${dative(j.recipientKey, j.recipientLabel)} на Kindle` }),
      el('p', { text: `«${j.title || item.title}» уже в пути. Обычно Kindle принимает книгу за пару минут.` }),
      el('p', { class: 'result-email', text: `${j.recipientEmail}${j.originalFormat && j.originalFormat !== 'epub' ? ' · сконвертировано из ' + String(j.originalFormat).toUpperCase() : ' · EPUB'}` }),
      el('div', { class: 'dialog-actions' },
        el('button', { class: 'btn btn-ghost', type: 'button', onClick: () => closeModal() }, 'Закрыть'),
        againBtn,
      ),
    );
  }

  const code = j.error?.code || '';
  const needsSettings = code === 'mail_not_configured' || code.startsWith('zlibrary_auth') || code === 'smtp_auth' || code === 'zlibrary_cookies_not_found';
  const actions = el('div', { class: 'dialog-actions' });
  actions.append(el('button', { class: 'btn btn-ghost', type: 'button', onClick: () => closeModal() }, 'Закрыть'));
  if (needsSettings) {
    actions.append(el('button', { class: 'btn btn-primary', type: 'button', onClick: () => { closeModal(); openSettings({ message: j.error?.message || '' }); } }, 'Открыть настройки'));
  } else {
    actions.append(el('button', {
      class: 'btn btn-primary', type: 'button',
      onClick: async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        b.textContent = 'Пробуем…';
        try {
          const res = await api('/api/send', {
            method: 'POST',
            body: { source: item.source, id: item.id, href: item.href, title: j.title || item.title, author: j.author || item.author, recipientKey: j.recipientKey },
          });
          startTracking(res.job, item);
        } catch (err) {
          b.disabled = false;
          b.textContent = 'Попробовать снова';
          toast(err.message || 'Не удалось отправить', 'error');
        }
      },
    }, 'Попробовать снова'));
  }

  return el('div', { class: 'result-state' },
    modalCloseButton(),
    el('div', { class: 'result-mark fail' }, iconEl('i-alert')),
    el('h3', { text: 'Не получилось отправить' }),
    el('p', { text: shortError(j.error?.message || 'Что-то пошло не так. Попробуйте ещё раз.', 260) }),
    el('p', { class: 'result-email', text: `«${j.title || item.title}»${j.author || item.author ? ` · ${j.author || item.author}` : ''}` }),
    actions,
  );
}

/* ---------- settings ---------- */
function settingsPill(ok, okText, badText) {
  return el('span', { class: `status-pill ${ok ? 'ok' : 'warn'}`, text: ok ? okText : badText });
}

function openSettings({ message = '' } = {}) {
  const s = state.settings;
  if (!s) { toast('Настройки ещё загружаются…', 'error'); refreshState(); return; }

  const mailPill = settingsPill(state.mailConfigured, 'настроена', 'не настроена');
  const zlibPill = settingsPill(state.zlibraryConnected, 'сессия активна', 'нужен вход');

  const gmailInput = el('input', { type: 'email', id: 'setGmail', value: s.gmailUser || '', placeholder: 'you@gmail.com', autocomplete: 'email', inputmode: 'email' });
  const passInput = el('input', {
    type: 'password', id: 'setPass', autocomplete: 'new-password',
    placeholder: s.hasAppPassword ? 'Сохранён — оставьте пустым, чтобы не менять' : '16-значный пароль приложения',
  });
  const nastiaInput = el('input', { type: 'email', id: 'setNastia', value: s.recipients?.nastia?.email || '', placeholder: 'kindle-address@kindle.com', inputmode: 'email' });
  const romanInput = el('input', { type: 'email', id: 'setRoman', value: s.recipients?.roman?.email || '', placeholder: 'kindle-address@kindle.com', inputmode: 'email' });
  const defaultSelect = el('select', { id: 'setDefault' },
    el('option', { value: 'nastia', selected: s.defaultRecipient === 'nastia' }, 'Настя'),
    el('option', { value: 'roman', selected: s.defaultRecipient === 'roman' }, 'Роман'),
  );

  const mailMsg = el('p', { class: 'settings-msg', role: 'status' });
  const zlibMsg = el('p', { class: 'settings-msg', role: 'status' });
  const saveMsg = el('p', { class: 'settings-msg', role: 'status' });

  function setMsg(node, text, kind = '') {
    node.className = `settings-msg${kind ? ' ' + kind : ''}`;
    node.textContent = text || '';
  }

  function collect() {
    const payload = {
      gmailUser: gmailInput.value.trim(),
      recipients: { nastia: { email: nastiaInput.value.trim() }, roman: { email: romanInput.value.trim() } },
      defaultRecipient: defaultSelect.value,
    };
    if (passInput.value.trim()) payload.gmailAppPassword = passInput.value.trim();
    return payload;
  }

  async function saveSettings({ silent = false } = {}) {
    try {
      const data = await api('/api/settings', { method: 'POST', body: collect() });
      state.settings = data.settings;
      state.mailConfigured = Boolean(data.mailConfigured);
      passInput.value = '';
      passInput.placeholder = state.settings.hasAppPassword ? 'Сохранён — оставьте пустым, чтобы не менять' : '16-значный пароль приложения';
      const ok = state.mailConfigured;
      mailPill.className = `status-pill ${ok ? 'ok' : 'warn'}`;
      mailPill.textContent = ok ? 'настроена' : 'не настроена';
      if (!state.recipientKey) state.recipientKey = state.settings.defaultRecipient;
      els.settingsBtn.classList.toggle('has-alert', !state.mailConfigured);
      if (!silent) { setMsg(saveMsg, 'Настройки сохранены', 'ok'); toast('Настройки сохранены'); }
      return true;
    } catch (err) {
      setMsg(mailMsg, err.message || 'Не удалось сохранить настройки', 'err');
      return false;
    }
  }

  const saveBtn = el('button', { class: 'btn btn-primary', type: 'button', id: 'saveSettingsBtn', onClick: () => saveSettings() }, 'Сохранить настройки');

  const testBtn = el('button', {
    class: 'btn btn-soft', type: 'button',
    onClick: async () => {
      testBtn.disabled = true;
      setMsg(mailMsg, 'Проверяем Gmail…');
      const saved = await saveSettings({ silent: true });
      if (!saved) { testBtn.disabled = false; return; }
      try {
        const res = await api('/api/settings/test', { method: 'POST' });
        setMsg(mailMsg, `Тестовое письмо отправлено на ${state.settings.gmailUser} — проверьте входящие.`, 'ok');
      } catch (err) {
        setMsg(mailMsg, err.message || 'Gmail не принял письмо', 'err');
      } finally {
        testBtn.disabled = false;
      }
    },
  }, 'Проверить отправку');

  const refreshZlibBtn = el('button', {
    class: 'btn btn-soft', type: 'button',
    onClick: async () => {
      refreshZlibBtn.disabled = true;
      setMsg(zlibMsg, 'Смотрю cookies в Zen и проверяю вход…');
      try {
        const res = await api('/api/zlibrary/refresh', { method: 'POST' });
        await refreshState();
        state.zlibraryConnected = true;
        zlibPill.className = 'status-pill ok';
        zlibPill.textContent = 'сессия активна';
        setMsg(zlibMsg, res.message || 'Сессия Z-Library обновлена из Zen', 'ok');
        toast('Сессия Z-Library обновлена');
      } catch (err) {
        await refreshState();
        zlibPill.className = `status-pill ${state.zlibraryConnected ? 'ok' : 'warn'}`;
        zlibPill.textContent = state.zlibraryConnected ? 'сессия активна' : 'нужен вход';
        setMsg(zlibMsg, err.message || 'Не удалось обновить сессию', 'err');
      } finally {
        refreshZlibBtn.disabled = false;
      }
    },
  }, 'Обновить сессию из Zen');

  const content = el('div', {},
    modalCloseButton(),
    el('p', { class: 'dialog-eyebrow', text: 'Настройки' }),

    el('section', { class: 'settings-section' },
      el('h4', {}, 'Почта Gmail ', mailPill),
      el('p', { class: 'settings-desc', text: 'Письма с книгами уходят через Gmail SMTP. Нужен пароль приложения — обычный пароль Google не подойдёт.' }),
      el('div', { class: 'field' },
        el('label', { for: 'setGmail', text: 'Gmail' }),
        gmailInput,
      ),
      el('div', { class: 'field' },
        el('label', { for: 'setPass', text: 'Пароль приложения' }),
        passInput,
        el('small', {},
          'Создать: ',
          el('a', { class: 'inline-link', href: 'https://myaccount.google.com/apppasswords', target: '_blank', rel: 'noopener noreferrer' }, 'myaccount.google.com/apppasswords'),
          ' → «Пароль приложения». Хранится только на этом компьютере.',
        ),
      ),
      el('div', { class: 'settings-actions' }, testBtn),
      mailMsg,
    ),

    el('section', { class: 'settings-section' },
      el('h4', {}, 'Получатели'),
      el('p', { class: 'settings-desc', text: 'Kindle-адреса, на которые можно отправлять книги. Оба должны быть в списке разрешённых отправителей в Amazon.' }),
      el('div', { class: 'field-row' },
        el('div', { class: 'field' }, el('label', { for: 'setNastia', text: 'Настя · Kindle' }), nastiaInput),
        el('div', { class: 'field' }, el('label', { for: 'setRoman', text: 'Роман · Kindle' }), romanInput),
      ),
      el('div', { class: 'field' },
        el('label', { for: 'setDefault', text: 'Кому по умолчанию' }),
        defaultSelect,
      ),
    ),

    el('section', { class: 'settings-section' },
      el('h4', {}, 'Z-Library ', zlibPill),
      el('p', { class: 'settings-desc', text: 'Сайт берёт вход в Z-Library из вашего браузера Zen. Если сессия истекла — войдите на z-library.sk в Zen и обновите её здесь.' }),
      el('div', { class: 'settings-actions' }, refreshZlibBtn),
      zlibMsg,
    ),

    saveMsg,
    el('div', { class: 'settings-foot' },
      el('button', { class: 'btn btn-ghost', type: 'button', onClick: () => closeModal() }, 'Закрыть'),
      saveBtn,
    ),
  );

  if (message) {
    mailMsg.className = 'settings-msg err';
    mailMsg.textContent = message;
  }

  openModal(content, { wide: true, mode: 'settings' });
  if (!window.matchMedia('(max-width: 640px)').matches) {
    requestAnimationFrame(() => (state.mailConfigured ? gmailInput : passInput).focus({ preventScroll: true }));
  }
}

/* ---------- events + init ---------- */
function bindEvents() {
  els.searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    runSearch(els.searchInput.value, { scroll: true });
  });

  els.sourceSwitch.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const source = btn.dataset.source;
    if (!source || source === state.source) return;
    state.source = source;
    $$('.seg-btn', els.sourceSwitch).forEach((b) => {
      const active = b === btn;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    updateSourceHint();
    if (state.query && state.searched) runSearch(state.query);
  });

  els.settingsBtn.addEventListener('click', () => openSettings());

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.activeModal) {
      if (state.activeModal.dismissible !== false) closeModal();
    }
  });
}

async function init() {
  bindEvents();
  updateSourceHint();
  await refreshState();
  const initial = new URLSearchParams(location.search).get('q');
  if (initial) {
    els.searchInput.value = initial;
    runSearch(initial);
  }
}

init();
