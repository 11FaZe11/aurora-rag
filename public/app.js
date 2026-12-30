const $ = (selector, root = document) => root.querySelector(selector);

const els = {
  sidebar: $('#sidebar'),
  scrim: $('#scrim'),
  menuBtn: $('#menuBtn'),
  sidebarClose: $('#sidebarClose'),
  newChatBtn: $('#newChatBtn'),
  docCount: $('#docCount'),
  chunkCount: $('#chunkCount'),
  topDocCount: $('#topDocCount'),
  modeLabel: $('#modeLabel'),
  docList: $('#docList'),
  docEmpty: $('#docEmpty'),
  dropzone: $('#dropzone'),
  fileInput: $('#fileInput'),
  sampleBtn: $('#sampleBtn'),
  chat: $('#chat'),
  welcome: $('#welcome'),
  suggestions: $('#suggestions'),
  suggestionHint: $('#suggestionHint'),
  messages: $('#messages'),
  form: $('#queryForm'),
  input: $('#questionInput'),
  sendBtn: $('#sendBtn'),
  toast: $('#toast'),
};

const state = {
  documents: [],
  stats: { documents: 0, chunks: 0, words: 0 },
  suggestions: [],
  messages: [],
  busy: false,
  samplesBusy: false,
};

const ICONS = {
  spark:
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3.5c1 4.4 3.1 6.5 7.5 7.5-4.4 1-6.5 3.1-7.5 7.5-1-4.4-3.1-6.5-7.5-7.5 4.4-1 6.5-3.1 7.5-7.5Z" fill="currentColor"/></svg>',
  doc:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3.5h6.5L18 8v12.5H7a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 7 3.5Z"/><path d="M13.5 3.5V8H18M9 12h5M9 15.5h3.5"/></svg>',
  trash:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 7h15M9.5 7V5h5v2M7 7l.8 12h8.4L17 7M10.5 10.5v5M13.5 10.5v5"/></svg>',
  arrow:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7M8.5 7H17v8.5"/></svg>',
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${formatNumber(count)} ${count === 1 ? singular : pluralForm}`;
}

function formatNumber(value) {
  return new Intl.NumberFormat('en-US').format(Number(value) || 0);
}

function timeNow() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function makeId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

let toastTimer = null;
function showToast(message, tone = '') {
  if (!els.toast) return;
  els.toast.textContent = message;
  els.toast.className = `toast show ${tone}`.trim();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.className = 'toast';
  }, 3600);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    // Keep data as null and use the HTTP status below.
  }
  if (!response.ok) {
    throw new Error(data?.error || `The request failed (${response.status}).`);
  }
  return data;
}

/* ---------- Knowledge base ---------- */

function applyState(data) {
  if (!data) return;
  state.documents = Array.isArray(data.documents) ? data.documents : [];
  state.stats = data.stats ?? { documents: 0, chunks: 0, words: 0 };
  state.suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
  renderKnowledgeBase();
}

async function refreshState() {
  applyState(await api('/api/state'));
}

function renderKnowledgeBase() {
  const { documents, stats } = state;
  els.docCount.textContent = plural(documents.length, 'doc');
  els.chunkCount.textContent = plural(stats.chunks, 'chunk');
  els.topDocCount.textContent = `${plural(documents.length, 'doc')} indexed`;
  els.modeLabel.textContent = 'Extractive answers';

  els.docEmpty.hidden = documents.length > 0;
  els.docList.innerHTML = documents
    .map((doc) => {
      const meta = `${plural(doc.chunkCount, 'chunk')}${doc.source === 'sample' ? ' · Sample' : ''}`;
      return `
        <li class="doc-item">
          <span class="doc-icon">${ICONS.doc}</span>
          <div class="doc-info">
            <span class="doc-title" title="${escapeHtml(doc.title)}">${escapeHtml(doc.title)}</span>
            <span class="doc-meta">${escapeHtml(meta)}</span>
          </div>
          <button class="doc-delete" type="button" data-id="${escapeHtml(doc.id)}" data-title="${escapeHtml(doc.title)}" aria-label="Remove ${escapeHtml(doc.title)}" title="Remove document">
            ${ICONS.trash}
          </button>
        </li>`;
    })
    .join('');

  els.suggestions.innerHTML = state.suggestions
    .map(
      (question) =>
        `<button class="suggestion" type="button" data-question="${escapeHtml(question)}"><span>${escapeHtml(question)}</span>${ICONS.arrow}</button>`,
    )
    .join('');
  els.suggestionHint.hidden = state.suggestions.length > 0;
}

function resetDeleteButton(button) {
  if (!button) return;
  clearTimeout(button._confirmTimer);
  button.classList.remove('confirming');
  button.dataset.confirm = '';
  const title = button.dataset.title || 'document';
  button.innerHTML = ICONS.trash;
  button.setAttribute('aria-label', `Remove ${title}`);
  button.title = 'Remove document';
}

async function deleteDocument(button) {
  const docId = button.dataset.id;
  const title = button.dataset.title || 'Document';
  button.disabled = true;
  button.textContent = 'Removing…';
  try {
    const data = await api(`/api/documents/${encodeURIComponent(docId)}`, { method: 'DELETE' });
    applyState(data.state);
    showToast(`Removed “${title}”.`, 'success');
  } catch (error) {
    resetDeleteButton(button);
    button.disabled = false;
    showToast(error.message, 'error');
  }
}

els.docList.addEventListener('click', (event) => {
  const button = event.target.closest('.doc-delete');
  if (!button || button.disabled) return;
  if (button.dataset.confirm !== 'yes') {
    button.dataset.confirm = 'yes';
    button.classList.add('confirming');
    button.textContent = 'Remove?';
    button.setAttribute('aria-label', `Confirm removal of ${button.dataset.title || 'document'}`);
    button._confirmTimer = setTimeout(() => resetDeleteButton(button), 3200);
    return;
  }
  deleteDocument(button);
});

const ALLOWED_EXTENSIONS = new Set(['pdf', 'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log']);
const MAX_TEXT_FILE_BYTES = 1_000_000;
const MAX_PDF_FILE_BYTES = 10 * 1024 * 1024;

function titleFromFilename(name) {
  return (
    name
      .replace(/\.[^.]+$/, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Untitled document'
  );
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function addFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;

  let added = 0;
  for (const file of files) {
    const extension = (file.name.split('.').pop() || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(extension)) {
      showToast(`Unsupported file type: “${file.name}”. Use .pdf, .txt, .md, .csv, or .json.`, 'error');
      continue;
    }

    const isPdf = extension === 'pdf';
    const maxBytes = isPdf ? MAX_PDF_FILE_BYTES : MAX_TEXT_FILE_BYTES;
    if (file.size > maxBytes) {
      showToast(
        isPdf
          ? `“${file.name}” is larger than 10 MB. Split it or reduce its size.`
          : `“${file.name}” is larger than 1 MB. Split it into smaller files.`,
        'error',
      );
      continue;
    }

    try {
      const title = titleFromFilename(file.name);
      let data;
      if (isPdf) {
        showToast(`Reading “${file.name}”…`);
        const base64 = arrayBufferToBase64(await file.arrayBuffer());
        data = await api('/api/documents/pdf', {
          method: 'POST',
          body: JSON.stringify({ title, data: base64, source: 'upload' }),
        });
      } else {
        const text = await file.text();
        if (text.trim().length < 20) {
          showToast(`“${file.name}” is too short to index.`, 'error');
          continue;
        }
        data = await api('/api/documents', {
          method: 'POST',
          body: JSON.stringify({ title, text, source: 'upload' }),
        });
      }
      added += 1;
      if (data.state) applyState(data.state);
    } catch (error) {
      showToast(error.message, 'error');
    }
  }

  if (added) {
    await refreshState().catch(() => {});
    showToast(`${plural(added, 'document')} added to the knowledge base.`, 'success');
  }
}

els.fileInput.addEventListener('change', async (event) => {
  const files = event.target.files;
  await addFiles(files);
  event.target.value = '';
});

for (const eventName of ['dragenter', 'dragover']) {
  els.dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    els.dropzone.classList.add('dragging');
  });
}

for (const eventName of ['dragleave', 'dragend', 'drop']) {
  els.dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    els.dropzone.classList.remove('dragging');
  });
}

els.dropzone.addEventListener('drop', (event) => {
  addFiles(event.dataTransfer?.files ?? []);
});

els.sampleBtn.addEventListener('click', async () => {
  if (state.samplesBusy) return;
  state.samplesBusy = true;
  els.sampleBtn.disabled = true;
  const original = els.sampleBtn.innerHTML;
  els.sampleBtn.textContent = 'Adding samples…';
  try {
    const data = await api('/api/documents/sample', { method: 'POST', body: '{}' });
    applyState(data.state);
    const added = Array.isArray(data.added) ? data.added : [];
    showToast(
      added.length ? `${plural(added.length, 'sample document')} added.` : 'Sample documents are already in the knowledge base.',
      'success',
    );
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    state.samplesBusy = false;
    els.sampleBtn.disabled = false;
    els.sampleBtn.innerHTML = original;
  }
});

/* ---------- Chat ---------- */

function formatAnswer(text) {
  return escapeHtml(text)
    .replace(/\[(\d+)\]/g, '<button class="cite" type="button" data-cite="$1" aria-label="Show source $1" title="Show source $1">$1</button>')
    .replace(/\n/g, '<br>');
}

function formatPassage(text) {
  return String(text ?? '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[-*]\s+/gm, '• ')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

function renderSources(message) {
  const sources = Array.isArray(message.sources) ? message.sources : [];
  if (!sources.length) return '';
  const items = sources
    .map((source) => {
      const canExpand = String(source.text ?? '').length > 190;
      return `
        <li class="source-card" data-n="${source.n}">
          <span class="source-num">${source.n}</span>
          <div class="source-heading">
            <span class="source-title">${escapeHtml(source.title)}</span>
            <span class="source-meta">relevance ${Math.round(source.relevance)}%</span>
          </div>
          <p class="source-text">${escapeHtml(formatPassage(source.text))}</p>
          ${
            canExpand
              ? `<button class="source-expand" type="button" aria-expanded="false">Show full passage</button>`
              : ''
          }
        </li>`;
    })
    .join('');

  return `
    <div class="sources-block">
      <div class="sources-title">Sources <span>${plural(sources.length, 'passage')} used</span></div>
      <ol class="source-list">${items}</ol>
    </div>`;
}

function renderMessage(message) {
  if (message.role === 'user') {
    return `
      <div class="msg user">
        <div class="user-bubble">${escapeHtml(message.content)}</div>
        <span class="msg-time">${escapeHtml(message.time || '')}</span>
      </div>`;
  }

  if (message.pending) {
    return `
      <div class="msg assistant">
        <span class="assistant-avatar">${ICONS.spark}</span>
        <div class="answer-card pending-card" role="status">
          <span class="typing" aria-hidden="true"><span></span><span></span><span></span></span>
          <span class="thinking-label">Searching your documents…</span>
        </div>
      </div>`;
  }

  if (message.error) {
    return `
      <div class="msg assistant">
        <span class="assistant-avatar">${ICONS.spark}</span>
        <div class="answer-card error-card">
          <div class="answer-head"><span class="answer-label">Could not answer</span></div>
          <p class="answer-text">${escapeHtml(message.content)}</p>
        </div>
      </div>`;
  }

  const sources = Array.isArray(message.sources) ? message.sources : [];
  const meta = message.meta ?? {};
  const metaParts = [];
  if (sources.length) metaParts.push(plural(sources.length, 'source'));
  if (Number.isFinite(meta.latencyMs)) metaParts.push(`${meta.latencyMs} ms`);

  return `
    <div class="msg assistant">
      <span class="assistant-avatar">${ICONS.spark}</span>
      <div class="answer-card">
        <div class="answer-head">
          <span class="answer-label">${sources.length ? 'Answer' : 'No match'}</span>
          <span class="answer-meta">${escapeHtml(metaParts.join(' · '))}</span>
        </div>
        <p class="answer-text">${formatAnswer(message.content)}</p>
        ${renderSources(message)}
      </div>
    </div>`;
}

function renderMessages() {
  const hasMessages = state.messages.length > 0;
  els.chat.classList.toggle('has-messages', hasMessages);
  els.welcome.hidden = hasMessages;
  els.messages.innerHTML = state.messages.map(renderMessage).join('');
}

function scrollToBottom() {
  requestAnimationFrame(() => {
    els.chat.scrollTop = els.chat.scrollHeight;
  });
}

function updateComposer() {
  els.sendBtn.disabled = state.busy || !els.input.value.trim();
}

function resizeInput() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 140)}px`;
}

async function askQuestion(text) {
  const question = String(text ?? '').trim();
  if (!question || state.busy) return;

  closeSidebar();
  state.busy = true;
  els.input.value = '';
  resizeInput();
  updateComposer();

  state.messages.push({ id: makeId(), role: 'user', content: question, time: timeNow() });
  const pendingId = makeId();
  state.messages.push({ id: pendingId, role: 'assistant', pending: true });
  renderMessages();
  scrollToBottom();

  try {
    const data = await api('/api/query', {
      method: 'POST',
      body: JSON.stringify({ question, topK: 4 }),
    });
    const index = state.messages.findIndex((message) => message.id === pendingId);
    if (index !== -1) {
      state.messages[index] = {
        id: pendingId,
        role: 'assistant',
        content: data.answer,
        sources: data.sources,
        grounded: data.grounded,
        meta: data.meta,
      };
      renderMessages();
      scrollToBottom();
    }
  } catch (error) {
    const index = state.messages.findIndex((message) => message.id === pendingId);
    if (index !== -1) {
      state.messages[index] = {
        id: pendingId,
        role: 'assistant',
        error: true,
        content: `${error.message} Check that the server is running, then try again.`,
      };
      renderMessages();
      scrollToBottom();
    }
    showToast(error.message, 'error');
  } finally {
    state.busy = false;
    updateComposer();
    els.input.focus();
  }
}

els.form.addEventListener('submit', (event) => {
  event.preventDefault();
  askQuestion(els.input.value);
});

els.input.addEventListener('input', () => {
  resizeInput();
  updateComposer();
});

els.input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!state.busy && els.input.value.trim()) askQuestion(els.input.value);
  }
});

els.suggestions.addEventListener('click', (event) => {
  const button = event.target.closest('.suggestion');
  if (!button) return;
  askQuestion(button.dataset.question || button.textContent);
});

els.messages.addEventListener('click', (event) => {
  const cite = event.target.closest('.cite');
  if (cite) {
    const message = cite.closest('.msg');
    const card = message?.querySelector(`.source-card[data-n="${cite.dataset.cite}"]`);
    if (!card) return;
    card.classList.add('expanded', 'highlight');
    const expandButton = card.querySelector('.source-expand');
    if (expandButton) {
      expandButton.textContent = 'Show less';
      expandButton.setAttribute('aria-expanded', 'true');
    }
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    window.setTimeout(() => card.classList.remove('highlight'), 2000);
    return;
  }

  const expandButton = event.target.closest('.source-expand');
  if (expandButton) {
    const card = expandButton.closest('.source-card');
    const expanded = card.classList.toggle('expanded');
    expandButton.textContent = expanded ? 'Show less' : 'Show full passage';
    expandButton.setAttribute('aria-expanded', String(expanded));
  }
});

els.newChatBtn.addEventListener('click', () => {
  if (state.busy) {
    showToast('Wait for the current answer to finish.');
    return;
  }
  state.messages = [];
  renderMessages();
  els.input.focus();
  els.chat.scrollTop = 0;
});

/* ---------- Mobile sidebar ---------- */

function openSidebar() {
  els.sidebar.classList.add('open');
  els.scrim.classList.add('visible');
  els.menuBtn.setAttribute('aria-expanded', 'true');
}

function closeSidebar() {
  els.sidebar.classList.remove('open');
  els.scrim.classList.remove('visible');
  els.menuBtn.setAttribute('aria-expanded', 'false');
}

els.menuBtn.addEventListener('click', openSidebar);
els.sidebarClose.addEventListener('click', closeSidebar);
els.scrim.addEventListener('click', closeSidebar);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeSidebar();
});

/* ---------- Boot ---------- */

async function init() {
  renderMessages();
  updateComposer();
  try {
    await refreshState();
  } catch (error) {
    showToast('Could not load the knowledge base. Is the server running?', 'error');
  }
  els.input.focus();
}

init();
