import { randomUUID } from 'node:crypto';

const STOP_WORDS = new Set(
  `a about above after again against all also am an and any are aren't as at be because been before being below between both but by can can't cannot could couldn't did didn't do does doesn't doing don't down during each few for from further had hadn't has hasn't have haven't having he he'd he'll he's her here here's hers herself him himself his how how's i i'd i'll i'm i've if in into is isn't it it's its itself let's may me might more most must mustn't my myself no nor not of off on once only or other ought our ours ourselves out over own same shall shan't she she'd she'll she's should shouldn't so some such than that that's the their theirs them themselves then there there's these they they'd they'll they're they've this those through to too under until up very was wasn't we we'd we'll we're we've were weren't what what's when when's where where's which while who who's whom why why's will with won't would wouldn't you you'd you'll you're you've your yours yourself yourselves`.split(
    /\s+/,
  ),
);

// Sparse hashed TF-IDF vectors. 4096 buckets keeps collisions rare for small knowledge bases.
const VECTOR_DIM = 4096;
const CHUNK_CHARS = 620;
const CHUNK_OVERLAP = 110;
const MIN_SCORE = 0.055;
const TITLE_WEIGHT = 0.35;
const MAX_PER_DOC = 3;

function hashTerm(term) {
  let hash = 2166136261;
  for (let i = 0; i < term.length; i += 1) {
    hash ^= term.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function stemWord(word) {
  // Plurals and third-person verbs. Keep singular words that end in s (atlas, status, analysis).
  if (word.length > 4 && word.endsWith('ies')) {
    word = `${word.slice(0, -3)}y`;
  } else if (word.length > 4 && /(?:s|x|z|ch|sh)es$/.test(word)) {
    word = word.slice(0, -2);
  } else if (word.length > 3 && word.endsWith('s') && !/(?:ss|us|is|as|os)$/.test(word)) {
    word = word.slice(0, -1);
  }

  if (word === 'uses') return 'use';

  // Verb endings.
  if (word.length > 5 && word.endsWith('ing')) {
    let base = word.slice(0, -3);
    if (/([b-df-hj-np-tv-z])\1$/.test(base) && !/(?:ll|ss|zz)$/.test(base)) base = base.slice(0, -1);
    word = base;
  } else if (word.length > 4 && word.endsWith('ed')) {
    let base = word.slice(0, -2);
    if (base.length > 2 && base.endsWith('v')) base += 'e';
    word = base;
  }

  // Adverbs such as "remotely" -> "remote".
  if (word.length > 5 && word.endsWith('ly')) word = word.slice(0, -2);
  return word;
}

export function normalizeToken(token) {
  return stemWord(String(token).toLowerCase().replace(/’/g, "'").replace(/'s$/, ''));
}

/** Content-bearing unigrams, in order. */
export function contentTerms(text) {
  const rawWords = String(text ?? '').toLowerCase().match(/[a-z0-9]+(?:['’][a-z]+)?/g) ?? [];
  const result = [];
  for (const raw of rawWords) {
    const lower = raw.replace(/’/g, "'");
    if (STOP_WORDS.has(lower) || lower.endsWith("n't")) continue;
    const word = stemWord(lower.replace(/'s$/, ''));
    if (word.length > 1 && !STOP_WORDS.has(word)) result.push(word);
  }
  return result;
}

/** Terms stored in the index. Unigrams rank more reliably than phrase pairs for short documents. */
export function indexTerms(text) {
  return contentTerms(text);
}

function termFrequencies(terms) {
  const tf = {};
  for (const term of terms) tf[term] = (tf[term] ?? 0) + 1;
  return tf;
}

function splitSentences(text) {
  return String(text)
    .split(/\n+|(?<=[.!?])\s+(?=[A-Z0-9"'(\[])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function splitLongUnit(unit, maxChars) {
  if (unit.length <= maxChars) return [unit];
  const pieces = [];
  let current = '';
  for (const word of unit.split(/\s+/)) {
    if (current && current.length + 1 + word.length > maxChars) {
      pieces.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

/**
 * Split text into overlapping, sentence-aware passages.
 * Lines (headings, list items, sentences) stay separate inside a chunk so
 * headings are never glued to the sentence that follows them.
 */
export function chunkText(raw, { maxChars = CHUNK_CHARS, overlapChars = CHUNK_OVERLAP } = {}) {
  const text = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return [];

  const units = [];
  for (const block of text.split(/\n{2,}/)) {
    for (const sentence of splitSentences(block)) {
      for (const piece of splitLongUnit(sentence, maxChars)) units.push(piece);
    }
  }

  const chunks = [];
  let current = [];
  let length = 0;

  const flush = () => {
    if (current.length) chunks.push(current.join('\n'));
  };

  for (const unit of units) {
    const extra = (current.length ? 1 : 0) + unit.length;
    if (current.length && length + extra > maxChars) {
      flush();
      // Carry the last whole lines forward as overlap, up to the overlap budget.
      const tail = [];
      let tailLength = 0;
      for (let i = current.length - 1; i >= 0; i -= 1) {
        const candidate = current[i];
        if (candidate.length > overlapChars) break;
        const added = (tail.length ? 1 : 0) + candidate.length;
        if (tail.length && tailLength + added > overlapChars) break;
        tail.unshift(candidate);
        tailLength += added;
      }
      while (tail.length && tailLength + 1 + unit.length > maxChars) {
        tailLength -= tail.shift().length + (tail.length ? 1 : 0);
      }
      current = tail;
      length = tailLength;
    }
    current.push(unit);
    length += (current.length > 1 ? 1 : 0) + unit.length;
  }
  flush();

  return [...new Set(chunks)];
}

export function createIndex() {
  return { version: 1, docs: [], chunks: [], idf: {}, titleVectors: new Map() };
}

function vectorize(tf, idf) {
  const weights = new Map();
  for (const [term, count] of Object.entries(tf)) {
    const termIdf = idf[term];
    if (!termIdf) continue;
    const weight = (1 + Math.log(count)) * termIdf;
    if (weight <= 0) continue;
    const bucket = hashTerm(term) % VECTOR_DIM;
    weights.set(bucket, (weights.get(bucket) ?? 0) + weight);
  }
  let norm = 0;
  for (const weight of weights.values()) norm += weight * weight;
  norm = Math.sqrt(norm) || 1;
  return [...weights.entries()]
    .map(([bucket, weight]) => [bucket, Number((weight / norm).toFixed(5))])
    .sort((a, b) => a[0] - b[0]);
}

function dot(a, bMap) {
  let total = 0;
  for (const [bucket, weight] of a) {
    const other = bMap.get(bucket);
    if (other !== undefined) total += weight * other;
  }
  return total;
}

function rebuild(index) {
  const total = index.chunks.length;
  const df = {};
  for (const chunk of index.chunks) {
    for (const term of Object.keys(chunk.tf)) df[term] = (df[term] ?? 0) + 1;
  }

  const idf = {};
  for (const [term, count] of Object.entries(df)) {
    idf[term] = Math.log(1 + (total - count + 0.5) / (count + 0.5));
  }
  index.idf = idf;

  for (const chunk of index.chunks) {
    chunk.vector = vectorize(chunk.tf, idf);
  }

  // Each document title gets its own vector. Title similarity boosts every
  // chunk in that document without drowning out the body-text ranking.
  const titleVectors = new Map();
  for (const doc of index.docs) {
    titleVectors.set(doc.id, vectorize(termFrequencies(indexTerms(doc.title)), idf));
  }
  index.titleVectors = titleVectors;
}

export function addDocument(index, { title, text, source = 'paste' }) {
  const cleanTitle = String(title ?? '').trim().slice(0, 120) || 'Untitled document';
  const cleanText = String(text ?? '').trim();
  const passages = chunkText(cleanText);
  if (!passages.length) throw new Error('The document has no readable text.');

  const now = new Date().toISOString();
  const doc = {
    id: randomUUID(),
    title: cleanTitle,
    source,
    createdAt: now,
    charCount: cleanText.length,
    wordCount: (cleanText.match(/\S+/g) ?? []).length,
    chunkCount: passages.length,
  };

  index.docs.push(doc);
  passages.forEach((passage, position) => {
    index.chunks.push({
      id: randomUUID(),
      docId: doc.id,
      title: cleanTitle,
      source,
      text: passage,
      position,
      tf: termFrequencies(indexTerms(passage)),
    });
  });

  rebuild(index);
  return doc;
}

export function removeDocument(index, docId) {
  const doc = index.docs.find((item) => item.id === docId);
  if (!doc) return null;
  index.docs = index.docs.filter((item) => item.id !== docId);
  index.chunks = index.chunks.filter((chunk) => chunk.docId !== docId);
  rebuild(index);
  return doc;
}

export function normalizeLoadedIndex(raw) {
  const index = createIndex();
  if (!raw || typeof raw !== 'object') return index;
  index.docs = Array.isArray(raw.docs) ? raw.docs : [];
  index.chunks = Array.isArray(raw.chunks)
    ? raw.chunks.map((chunk) => ({ ...chunk, tf: chunk.tf ?? {} }))
    : [];
  rebuild(index);
  return index;
}

export function search(index, query, topK = 4) {
  const queryTerms = indexTerms(query);
  if (!queryTerms.length || !index.chunks.length) return [];

  const counts = termFrequencies(queryTerms);
  const weights = new Map();
  for (const [term, tf] of Object.entries(counts)) {
    const idf = index.idf[term];
    if (!idf) continue; // Ignore words that never appear in the knowledge base.
    const weight = (1 + Math.log(tf)) * idf;
    const bucket = hashTerm(term) % VECTOR_DIM;
    weights.set(bucket, (weights.get(bucket) ?? 0) + weight);
  }
  let norm = 0;
  for (const weight of weights.values()) norm += weight * weight;
  norm = Math.sqrt(norm);
  if (!norm) return [];
  for (const bucket of weights.keys()) weights.set(bucket, weights.get(bucket) / norm);

  const scored = [];
  for (const chunk of index.chunks) {
    if (!chunk.vector) continue;
    const titleVector = index.titleVectors?.get(chunk.docId) ?? [];
    const titleSimilarity = TITLE_WEIGHT * dot(titleVector, weights);
    const score = dot(chunk.vector, weights) + titleSimilarity;
    if (score >= MIN_SCORE) scored.push({ chunk, score });
  }

  scored.sort((a, b) => b.score - a.score || a.chunk.position - b.chunk.position);

  const limit = Math.max(1, Math.min(8, Number(topK) || 4));
  const hits = [];
  const perDoc = new Map();
  for (const item of scored) {
    const count = perDoc.get(item.chunk.docId) ?? 0;
    if (count >= MAX_PER_DOC) continue;
    perDoc.set(item.chunk.docId, count + 1);
    hits.push({ ...item.chunk, score: Number(item.score.toFixed(4)) });
    if (hits.length >= limit) break;
  }
  return hits;
}

function cleanSentence(raw) {
  return String(raw)
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/^>\s+/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const META_SENTENCE =
  /^(?:this|the)\s+(?:policy|document|guide|brief|page|section|article|handbook)\s+(?:explains|covers|describes|outlines|is about|provides)\b|^it covers\b/i;

const FULL_DATE_PATTERN =
  /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:,?\s+\d{4})?\b|\b\d{1,2}:\d{2}\s?(?:am|pm)\b/i;

const WEEKDAY_PATTERN = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;

const DURATION_PATTERN =
  /\b\d+\s+(?:business\s+)?(?:day|week|month|year|hour|minute)s?\b|\b(?:within|after|before|by)\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)\b|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:business\s+)?(?:day|week|month|year|hour|minute)s?\s+(?:after|before|later|earlier)\b/i;

const QUANTITY_PATTERN =
  /(?:\$|usd|eur|gbp)\s?\d|\b\d+(?:[.,]\d+)?\s?(?:usd|dollars?|percent|%|seats?|dashboards?|(?:business\s+)?days?|weeks?|months?|years?|hours?|minutes?)\b|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|fifty|hundred)\s+(?:days?|weeks?|months?|years?|hours?|minutes?|seats?|dashboards?)\b/i;

function isUsableSentence(raw, cleaned) {
  if (/^#{1,6}\s+/.test(raw.trim())) return false; // Headings work better as source context.
  if (META_SENTENCE.test(cleaned)) return false; // "This policy explains..." adds no facts.
  if (cleaned.length < 28) return false;
  const wordCount = (cleaned.match(/\S+/g) ?? []).length;
  if (wordCount < 5) return false;
  if (cleaned.endsWith(':')) return false;
  return true;
}

/**
 * Score every sentence in the top passages, then pick the best one or two.
 * Question type matters: "when" should prefer dates and "how much" should prefer numbers.
 */
function collectCandidates(hits, querySet, question) {
  const lowerQuestion = question.toLowerCase();
  const wantsCalendar = /\b(?:when|what date|what time|what day)\b/.test(lowerQuestion);
  const wantsDuration =
    /\b(?:how long|how soon|how many (?:days|weeks|months|years|hours|minutes)|deadline|until when)\b/.test(
      lowerQuestion,
    );
  const wantsNumber =
    /\b(?:how much|how many|cost|costs|price|pricing|fee|fees|salary|allowance|budget|percent|percentage)\b/.test(
      lowerQuestion,
    );

  const candidates = [];
  hits.forEach((hit, hitIndex) => {
    const sentences = splitSentences(hit.text);
    let headingTerms = new Set();
    sentences.forEach((raw, sentenceIndex) => {
      const trimmed = raw.trim();
      // Heading words apply to the sentences below them, even if a sentence
      // never repeats the topic word itself (common under "Phishing and email").
      if (/^#{1,6}\s+/.test(trimmed)) {
        headingTerms = new Set(contentTerms(cleanSentence(trimmed)));
        return;
      }
      const cleaned = cleanSentence(trimmed);
      if (!isUsableSentence(trimmed, cleaned)) return;
      const sentenceTerms = new Set(contentTerms(cleaned));
      let overlap = 0;
      for (const term of querySet) {
        if (sentenceTerms.has(term) || headingTerms.has(term)) overlap += 1;
      }
      if (overlap === 0) return;

      let score = overlap;
      if (wantsCalendar) {
        if (FULL_DATE_PATTERN.test(cleaned)) score += 2.5;
        else if (WEEKDAY_PATTERN.test(cleaned)) score += 1;
      }
      if (wantsDuration && DURATION_PATTERN.test(cleaned)) score += 1.5;
      if (wantsNumber && QUANTITY_PATTERN.test(cleaned)) score += 1;
      // Prefer sentences from higher-ranked passages and earlier in a passage.
      score -= hitIndex * 0.12 + sentenceIndex * 0.01;
      candidates.push({ hitIndex, sentenceIndex, cleaned, score, key: cleaned.toLowerCase() });
    });
  });

  candidates.sort((a, b) => b.score - a.score || a.hitIndex - b.hitIndex || a.sentenceIndex - b.sentenceIndex);
  return candidates;
}

export function answerQuestion(index, question, { topK = 4 } = {}) {
  const startedAt = performance.now();
  const cleanQuestion = String(question ?? '').trim();
  const safeTopK = Math.max(1, Math.min(8, Number(topK) || 4));
  const latencyMs = () => Math.round(performance.now() - startedAt);
  // Look a little deeper than requested so one document can contribute several sections.
  const hits = search(index, cleanQuestion, Math.min(8, Math.max(6, safeTopK + 2)));

  if (!hits.length) {
    return {
      answer:
        index.chunks.length === 0
          ? 'There are no documents in the knowledge base yet. Add a document, then ask again.'
          : 'I could not find a passage that answers this question. Try rephrasing it, or add a document that covers this topic.',
      sources: [],
      grounded: false,
      meta: { topK: safeTopK, latencyMs: latencyMs() },
    };
  }

  const querySet = new Set(contentTerms(cleanQuestion));
  const candidates = collectCandidates(hits, querySet, cleanQuestion);

  if (!candidates.length) {
    return {
      answer: 'I found related passages, but I could not build a clear answer from them. Try a more specific question.',
      sources: [],
      grounded: false,
      meta: { topK: safeTopK, candidates: hits.length, latencyMs: latencyMs() },
    };
  }

  const bestScore = candidates[0].score;
  const chosen = [];
  const perHit = new Map();
  const usedSentences = new Set();
  for (const candidate of candidates) {
    if (chosen.length >= 2) break;
    if (candidate.score < bestScore * 0.65) break; // Sorted: everything left is weaker.
    if ((perHit.get(candidate.hitIndex) ?? 0) >= 2) continue;
    if (usedSentences.has(candidate.key)) continue;
    usedSentences.add(candidate.key);
    perHit.set(candidate.hitIndex, (perHit.get(candidate.hitIndex) ?? 0) + 1);
    chosen.push(candidate);
  }
  chosen.sort((a, b) => a.hitIndex - b.hitIndex || a.sentenceIndex - b.sentenceIndex);

  const groups = new Map();
  for (const candidate of chosen) {
    if (!groups.has(candidate.hitIndex)) groups.set(candidate.hitIndex, []);
    groups.get(candidate.hitIndex).push(candidate);
  }

  const answerParts = [];
  const sources = [];
  const MAX_ANSWER_CHARS = 620;

  for (const [hitIndex, group] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    const hit = hits[hitIndex];
    const citation = sources.length + 1;
    let passage = group.map((item) => item.cleaned).join(' ');
    let truncated = false;
    const currentLength = answerParts.reduce((sum, part) => sum + part.length + 1, 0);
    if (currentLength + passage.length > MAX_ANSWER_CHARS) {
      const room = MAX_ANSWER_CHARS - currentLength;
      if (room < 120) break;
      passage = `${passage.slice(0, room).replace(/\s+\S*$/, '')}…`;
      truncated = true;
    }

    answerParts.push(`${passage} [${citation}]`);
    sources.push({
      n: citation,
      docId: hit.docId,
      chunkId: hit.id,
      title: hit.title,
      text: hit.text,
      score: hit.score,
      relevance: Math.max(1, Math.min(99, Math.round(hit.score * 100))),
      position: hit.position + 1,
    });
    if (truncated) break;
  }

  if (!answerParts.length) {
    return {
      answer: 'I found related passages, but I could not build a clear answer from them. Try a more specific question.',
      sources: [],
      grounded: false,
      meta: { topK: safeTopK, candidates: hits.length, latencyMs: latencyMs() },
    };
  }

  return {
    answer: answerParts.join(' '),
    sources,
    grounded: true,
    meta: { topK: safeTopK, candidates: hits.length, latencyMs: latencyMs() },
  };
}
