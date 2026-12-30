import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, rename, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  answerQuestion,
  addDocument,
  createIndex,
  normalizeLoadedIndex,
  removeDocument,
} from './lib/rag.mjs';
import { extractPdfText, PdfExtractionError } from './lib/pdf.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const SAMPLES_DIR = path.join(ROOT, 'samples');
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'index.json');

const PORT = Number(process.env.PORT) || 3005;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY_BYTES = 1_500_000;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const MAX_PDF_BODY_BYTES = Math.ceil((MAX_PDF_BYTES * 4) / 3) + 100_000;
const MAX_DOCUMENT_CHARS = 500_000;
const MIN_DOCUMENT_CHARS = 20;

const SAMPLE_QUESTIONS = [
  { doc: 'Remote Work Policy', question: 'What is the remote work policy?' },
  { doc: 'Refunds and Returns', question: 'How long do refunds take?' },
  { doc: 'Project Atlas Launch Brief', question: 'When does Project Atlas launch?' },
  { doc: 'IT Guide: Devices and Account Security', question: 'How do I report a lost laptop?' },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let index = createIndex();
let writeQueue = Promise.resolve();

function buildState() {
  const documents = [...index.docs]
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(({ id, title, source, createdAt, chunkCount, wordCount }) => ({
      id,
      title,
      source,
      createdAt,
      chunkCount,
      wordCount,
    }));

  const sampleTitles = new Set(index.docs.filter((doc) => doc.source === 'sample').map((doc) => doc.title));
  const suggestions = SAMPLE_QUESTIONS.filter((item) => sampleTitles.has(item.doc)).map((item) => item.question);

  return {
    mode: 'extractive',
    stats: {
      documents: index.docs.length,
      chunks: index.chunks.length,
      words: index.docs.reduce((sum, doc) => sum + (doc.wordCount ?? 0), 0),
    },
    documents,
    suggestions,
  };
}

async function persist() {
  writeQueue = writeQueue
    .catch(() => {})
    .then(async () => {
      await mkdir(DATA_DIR, { recursive: true });
      const payload = {
        version: 1,
        docs: index.docs,
        chunks: index.chunks.map(({ vector, ...chunk }) => chunk),
      };
      const tempFile = `${DATA_FILE}.${process.pid}.tmp`;
      await writeFile(tempFile, JSON.stringify(payload), 'utf8');
      await rename(tempFile, DATA_FILE);
    });
  return writeQueue;
}

async function readSampleDocs() {
  const entries = (await readdir(SAMPLES_DIR)).filter((name) => name.endsWith('.md')).sort();
  const docs = [];
  for (const name of entries) {
    const raw = (await readFile(path.join(SAMPLES_DIR, name), 'utf8')).trim();
    const heading = raw.match(/^#\s+(.+)$/m);
    const title = heading ? heading[1].trim() : name.replace(/\.md$/i, '').replace(/[-_]+/g, ' ');
    const text = heading ? raw.replace(/^#\s+.+(\r?\n)?/, '').trim() : raw;
    docs.push({ title, text });
  }
  return docs;
}

async function addSampleDocuments() {
  const added = [];
  for (const sample of await readSampleDocs()) {
    if (index.docs.some((doc) => doc.title.toLowerCase() === sample.title.toLowerCase())) continue;
    addDocument(index, { title: sample.title, text: sample.text, source: 'sample' });
    added.push(sample.title);
  }
  return added;
}

async function boot() {
  let exists = false;
  try {
    await stat(DATA_FILE);
    exists = true;
  } catch {
    exists = false;
  }

  if (exists) {
    try {
      const raw = JSON.parse(await readFile(DATA_FILE, 'utf8'));
      index = normalizeLoadedIndex(raw);
      return;
    } catch (error) {
      console.warn(`Could not read ${DATA_FILE}; starting with sample documents.`, error.message);
    }
  }

  index = createIndex();
  await addSampleDocuments();
  await persist();
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

async function readJsonBody(
  req,
  { maxBytes = MAX_BODY_BYTES, tooLargeMessage = 'The request is too large. Use files smaller than 1 MB.' } = {},
) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, tooLargeMessage);
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object.');
    }
    return parsed;
  } catch {
    throw new HttpError(400, 'The request body must be valid JSON.');
  }
}

function readTitle(body) {
  return String(body.title ?? '').trim().slice(0, 120) || 'Untitled document';
}

function ensureTitleIsAvailable(title) {
  if (index.docs.some((doc) => doc.title.toLowerCase() === title.toLowerCase())) {
    throw new HttpError(409, `A document named "${title}" already exists. Remove it first or rename the file.`);
  }
}

async function handleApi(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, buildState());
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, documents: index.docs.length, chunks: index.chunks.length });
  }

  if (req.method === 'POST' && pathname === '/api/documents') {
    const body = await readJsonBody(req);
    const title = readTitle(body);
    const text = String(body.text ?? '').replace(/\u0000/g, '').trim();

    if (text.length < MIN_DOCUMENT_CHARS) {
      throw new HttpError(400, 'This document is too short to index. Add at least 20 characters.');
    }
    if (text.length > MAX_DOCUMENT_CHARS) {
      throw new HttpError(413, 'This document is too long. Keep it under 500,000 characters.');
    }
    ensureTitleIsAvailable(title);

    const source = body.source === 'upload' ? 'upload' : 'paste';
    const doc = addDocument(index, { title, text, source });
    await persist();
    return sendJson(res, 201, { document: doc, state: buildState() });
  }

  if (req.method === 'POST' && pathname === '/api/documents/pdf') {
    const body = await readJsonBody(req, {
      maxBytes: MAX_PDF_BODY_BYTES,
      tooLargeMessage: 'The PDF is too large. Keep files under 10 MB.',
    });
    const title = readTitle(body);

    let encoded = typeof body.data === 'string' ? body.data : '';
    const commaIndex = encoded.startsWith('data:') ? encoded.indexOf(',') : -1;
    if (commaIndex !== -1) encoded = encoded.slice(commaIndex + 1);
    encoded = encoded.replace(/\s+/g, '');
    if (!encoded) throw new HttpError(400, 'The PDF data is missing.');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw new HttpError(400, 'The PDF data is not valid base64.');
    }

    const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
    const size = Math.floor((encoded.length * 3) / 4) - padding;
    if (size > MAX_PDF_BYTES) {
      throw new HttpError(413, 'This PDF is larger than 10 MB. Split it or reduce its size.');
    }

    ensureTitleIsAvailable(title);
    const buffer = Buffer.from(encoded, 'base64');
    if (!buffer.length) throw new HttpError(400, 'The PDF file is empty.');

    let extracted;
    try {
      extracted = await extractPdfText(buffer);
    } catch (error) {
      if (error instanceof PdfExtractionError) throw new HttpError(422, error.message);
      throw error;
    }

    const text = extracted.text;
    if (text.length < MIN_DOCUMENT_CHARS) {
      throw new HttpError(422, 'This PDF has too little selectable text to index. OCR is not supported.');
    }
    if (text.length > MAX_DOCUMENT_CHARS) {
      throw new HttpError(413, 'This PDF contains too much text. Keep the extracted text under 500,000 characters.');
    }

    const doc = addDocument(index, { title, text, source: 'upload' });
    await persist();
    return sendJson(res, 201, { document: doc, state: buildState(), meta: { pages: extracted.pages } });
  }

  if (req.method === 'POST' && pathname === '/api/documents/sample') {
    const added = await addSampleDocuments();
    if (added.length) await persist();
    return sendJson(res, 200, { added, state: buildState() });
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/documents/')) {
    const docId = decodeURIComponent(pathname.slice('/api/documents/'.length));
    if (!docId || docId.includes('/')) throw new HttpError(400, 'Invalid document id.');
    const removed = removeDocument(index, docId);
    if (!removed) throw new HttpError(404, 'That document no longer exists.');
    await persist();
    return sendJson(res, 200, { removed: { id: removed.id, title: removed.title }, state: buildState() });
  }

  if (req.method === 'POST' && pathname === '/api/query') {
    const body = await readJsonBody(req);
    const question = String(body.question ?? '').trim();
    if (!question) throw new HttpError(400, 'Type a question first.');
    if (question.length > 500) throw new HttpError(400, 'Keep questions under 500 characters.');
    const topK = Math.max(1, Math.min(8, Number(body.topK) || 4));
    const result = answerQuestion(index, question, { topK });
    return sendJson(res, 200, result);
  }

  throw new HttpError(404, 'That API route does not exist.');
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end('Method not allowed');
  }

  let relative;
  try {
    relative = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    return res.end('Bad request');
  }

  const filePath = path.resolve(PUBLIC_DIR, `.${relative}`);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('Not a file');
    const data = await readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

const server = createServer(async (req, res) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    return sendError(res, 400, 'Bad request.');
  }

  if (pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, pathname);
    } catch (error) {
      const status = Number(error.status) || 500;
      if (status >= 500) console.error(error);
      if (!res.headersSent) {
        sendError(res, status, status >= 500 ? 'Something went wrong on the server. Please try again.' : error.message);
      } else {
        res.end();
      }
    }
    return;
  }

  await serveStatic(req, res, pathname);
});

async function start() {
  await boot();
  server.listen(PORT, HOST, () => {
    console.log(`Aurora RAG is running at http://localhost:${PORT}`);
    console.log(`Indexed: ${index.docs.length} documents, ${index.chunks.length} chunks`);
  });
}

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Set PORT to a free port and try again.`);
  } else {
    console.error(error);
  }
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}

start().catch((error) => {
  console.error(error);
  process.exit(1);
});
