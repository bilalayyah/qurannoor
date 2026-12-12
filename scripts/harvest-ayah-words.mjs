#!/usr/bin/env node
/**
 * One-time harvest of per-ayah word-by-word data from the public Quran
 * Foundation API (api.quran.com/api/v4, no credentials), written to
 * server/ayahWords.json for offline use by
 * scripts/generate-ayah-pages.mjs. Re-run only if the upstream word
 * data ever changes; the generator never calls the API at build time.
 *
 * Why: generated ayah pages seeded a verse with no `words` array, so
 * AyahPage rendered no Word by Word section (Phase 2 preview finding,
 * 2026-12-12). Seeding the real words + baking the section markup
 * restores parity with Chromium snapshot pages, no src/ change.
 *
 * Storage: compact tuples per word —
 *   [id, charType, text_qpc_hafs, text_uthmani, text_indopak,
 *    text_uthmani_tajweed, text, translation, transliteration]
 * charType 0 = word, 1 = end marker. A null text variant means
 * "identical to text_qpc_hafs"; null translation/transliteration means
 * the API text was null. The generator reconstructs the exact word
 * objects the client receives from the API (position/audio_url derived
 * by the API's own patterns; page_number from server/ayahPages.json;
 * line_number omitted — the client never reads it).
 *
 * Zero-error rule: rendered word Arabic is text_qpc_hafs verbatim
 * (getWordArabicText prefers it over text_uthmani). Validation before
 * writing: 114 chapters, 6,236 ayahs, verse counts and keys match
 * server/chaptersCatalog.json; every ayah's words are position-
 * sequential, all char_type "word" except a final "end" marker; word ids
 * unique within each ayah; every text_qpc_hafs
 * is non-empty with zero U+06DF (the UthmanicHafs black-dot char);
 * and each ayah's word text_qpc_hafs character sequence (whitespace
 * aside — verse orthography joins a few forms word segmentation
 * splits) reproduces public/quran-search-index.json Arabic
 * (itself byte-verified vs the API by scripts/verify-quran-index.mjs).
 * Any failure aborts without writing.
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const API_BASE = 'https://api.quran.com/api/v4';
const PER_PAGE = 50;
const REQUEST_DELAY_MS = 120;
const MAX_ATTEMPTS = 5;
const WORD_FIELDS = 'text_qpc_hafs,text_uthmani,text_indopak,text_uthmani_tajweed';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJsonWithRetry(url) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (res.ok) return res.json();
    lastError = new Error(`HTTP ${res.status} for ${url}`);
    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const delay =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : 1000 * 2 ** (attempt - 1);
      console.warn(`  ${res.status} — backing off ${delay} ms (attempt ${attempt}/${MAX_ATTEMPTS})`);
      await sleep(delay);
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

async function fetchChapterVerses(chapterId) {
  const verses = [];
  let page = 1;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const url =
      `${API_BASE}/verses/by_chapter/${chapterId}` +
      `?language=en&words=true&word_fields=${WORD_FIELDS}` +
      `&per_page=${PER_PAGE}&page=${page}`;
    const data = await fetchJsonWithRetry(url);
    if (!Array.isArray(data.verses) || data.verses.length === 0) break;
    verses.push(...data.verses);
    const totalPages = data.pagination?.total_pages;
    if (!totalPages || page >= totalPages) break;
    page += 1;
    await sleep(REQUEST_DELAY_MS);
  }
  return verses;
}

function toTuple(word, verseKey) {
  const qpc = word.text_qpc_hafs;
  if (!qpc) throw new Error(`${verseKey} word id ${word.id}: empty text_qpc_hafs`);
  if (qpc.includes('\u06DF')) {
    throw new Error(`${verseKey} word id ${word.id}: U+06DF in text_qpc_hafs — refusing`);
  }
  const variant = (value) => (value == null || value === qpc ? null : value);
  return [
    word.id,
    word.char_type_name === 'end' ? 1 : 0,
    qpc,
    variant(word.text_uthmani),
    variant(word.text_indopak),
    variant(word.text_uthmani_tajweed),
    variant(word.text),
    word.translation?.text ?? null,
    word.transliteration?.text ?? null,
  ];
}

function toSurahSlug(nameSimple) {
  return nameSimple
    .toLowerCase()
    .replace(/['`’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * For each committed snapshot ayah page, compare its seed words with
 * the harvested tuples field-by-field. Returns ayahs checked.
 */
function crossValidateSnapshots(wordsByChapter, catalog) {
  let checked = 0;
  for (const chapter of catalog) {
    const slug = toSurahSlug(chapter.name_simple);
    const slugDir = path.join(repoRoot, 'public/ayah', slug);
    if (!existsSync(slugDir)) continue;
    for (const entry of readdirSync(slugDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const ayah = Number(entry.name);
      const htmlPath = path.join(slugDir, entry.name, 'index.html');
      if (!Number.isInteger(ayah) || !existsSync(htmlPath)) continue;
      const html = readFileSync(htmlPath, 'utf8');
      const seedMatch = html.match(
        /<script id="__prerender-data__" type="application\/json">(.*?)<\/script>/s
      );
      if (!seedMatch) throw new Error(`snapshot ${slug}/${ayah}: no seed`);
      const seed = JSON.parse(seedMatch[1]);
      const verseKey = `${chapter.id}:${ayah}`;
      const seedVerse = seed[`verses:by_key:${verseKey}:20:7`]?.verse;
      if (!seedVerse?.words) throw new Error(`snapshot ${verseKey}: seed verse/words missing`);
      const tuples = wordsByChapter[String(chapter.id)][ayah - 1];
      if (tuples.length !== seedVerse.words.length) {
        throw new Error(
          `snapshot ${verseKey}: ${seedVerse.words.length} seed words vs ${tuples.length} harvested`
        );
      }
      seedVerse.words.forEach((word, j) => {
        const t = tuples[j];
        const variant = (v) => v ?? t[2];
        const pairs = [
          ['id', word.id, t[0]],
          ['char_type_name', word.char_type_name, t[1] === 1 ? 'end' : 'word'],
          ['text_qpc_hafs', word.text_qpc_hafs, t[2]],
          ['text_uthmani', word.text_uthmani, variant(t[3])],
          ['text_indopak', word.text_indopak, variant(t[4])],
          ['text_uthmani_tajweed', word.text_uthmani_tajweed, variant(t[5])],
          ['text', word.text, variant(t[6])],
          ['translation.text', word.translation?.text ?? null, t[7]],
          ['transliteration.text', word.transliteration?.text ?? null, t[8]],
        ];
        for (const [field, seedValue, harvestedValue] of pairs) {
          if (seedValue !== harvestedValue) {
            throw new Error(
              `snapshot ${verseKey} word ${j} ${field}: seed ${JSON.stringify(seedValue)} ` +
                `vs harvested ${JSON.stringify(harvestedValue)}`
            );
          }
        }
      });
      checked += 1;
    }
  }
  if (checked === 0) throw new Error('no snapshot ayahs found for cross-validation');
  return checked;
}

async function main() {
  const catalog = JSON.parse(readFileSync(path.join(repoRoot, 'server/chaptersCatalog.json'), 'utf8'));
  if (!Array.isArray(catalog) || catalog.length !== 114) {
    throw new Error(`catalog chapters ${catalog?.length}, expected 114`);
  }
  const indexRows = JSON.parse(
    readFileSync(path.join(repoRoot, 'public/quran-search-index.json'), 'utf8')
  );
  const indexByKey = new Map(indexRows.map((r) => [r[0], r]));
  if (indexByKey.size !== 6236) throw new Error(`search index keys ${indexByKey.size}, expected 6236`);

  const wordsByChapter = {};
  let totalAyahs = 0;
  let totalWords = 0;
  for (const chapter of catalog) {
    const verses = await fetchChapterVerses(chapter.id);
    if (verses.length !== chapter.verses_count) {
      throw new Error(
        `chapter ${chapter.id}: API ${verses.length} verses vs catalog ${chapter.verses_count}`
      );
    }
    const chapterWords = verses.map((verse, i) => {
      const verseKey = `${chapter.id}:${i + 1}`;
      if (verse.verse_key !== verseKey) {
        throw new Error(`chapter ${chapter.id}: verse ${i + 1} key ${verse.verse_key}, expected ${verseKey}`);
      }
      const words = verse.words;
      if (!Array.isArray(words) || words.length < 2) {
        throw new Error(`${verseKey}: ${words?.length} word entries, expected >= 2`);
      }
      const seenIds = new Set();
      words.forEach((word, j) => {
        if (word.position !== j + 1) {
          throw new Error(`${verseKey}: word ${j} position ${word.position}, expected ${j + 1}`);
        }
        const expectedType = j === words.length - 1 ? 'end' : 'word';
        if (word.char_type_name !== expectedType) {
          throw new Error(
            `${verseKey}: word ${j} char_type ${word.char_type_name}, expected ${expectedType}`
          );
        }
        if (!Number.isInteger(word.id) || word.id < 1 || seenIds.has(word.id)) {
          throw new Error(`${verseKey}: bad or duplicate word id ${word.id}`);
        }
        seenIds.add(word.id);
      });
      const joined = words
        .filter((w) => w.char_type_name === 'word')
        .map((w) => w.text_qpc_hafs)
        .join(' ');
      // Verse-level orthography differs from word segmentation in
      // whitespace only (NBSP after the rub-el-hizb marker ۞; a few
      // joined forms like 15:7 لَّوْمَا split into two words). Word
      // text itself is verbatim, so compare character sequences with
      // all whitespace removed from both sides.
      const stripWs = (s) => s.replace(/\s+/g, '');
      const indexArabic = indexByKey.get(verseKey)?.[1];
      if (!indexArabic || stripWs(joined) !== stripWs(indexArabic)) {
        throw new Error(`${verseKey}: joined word text_qpc_hafs != search-index Arabic`);
      }
      totalWords += words.length - 1;
      return words.map((w) => toTuple(w, verseKey));
    });
    wordsByChapter[String(chapter.id)] = chapterWords;
    totalAyahs += verses.length;
    if (chapter.id % 20 === 0 || chapter.id === 114) {
      console.log(`  chapters 1-${chapter.id} harvested (${totalAyahs} ayahs, ${totalWords} words)`);
    }
    await sleep(REQUEST_DELAY_MS);
  }

  if (totalAyahs !== 6236) throw new Error(`total ayahs ${totalAyahs}, expected 6236`);
  // Cross-validate against every committed Chromium snapshot seed: the
  // harvested tuples must reproduce the exact word objects the live
  // site already renders on snapshot ayah pages.
  const snapshotChecked = crossValidateSnapshots(wordsByChapter, catalog);
  console.log(`  snapshot seed cross-validation: ${snapshotChecked} ayahs match`);

  const lines = [
    '{',
    '  "source": "api.quran.com/api/v4 verses/by_chapter language=en words=true word_fields=text_qpc_hafs,text_uthmani,text_indopak,text_uthmani_tajweed (public, no credentials)",',
    '  "note": "Per-ayah word-by-word tuples [id, charType(0=word,1=end), text_qpc_hafs, text_uthmani, text_indopak, text_uthmani_tajweed, text, translation, transliteration]; null text variant = identical to text_qpc_hafs. Chapter id -> array indexed by ayah-1. Regenerate with scripts/harvest-ayah-words.mjs; do not hand-edit.",',
    '  "words": {',
    ...catalog.map(
      (chapter, i) =>
        `    "${chapter.id}": ${JSON.stringify(wordsByChapter[String(chapter.id)])}${i < catalog.length - 1 ? ',' : ''}`
    ),
    '  }',
    '}',
    '',
  ];
  const outPath = path.join(repoRoot, 'server/ayahWords.json');
  writeFileSync(outPath, lines.join('\n'), 'utf8');
  const bytes = Buffer.byteLength(lines.join('\n'));
  console.log(
    `Wrote ${outPath}: 114 chapters, ${totalAyahs} ayahs, ${totalWords} words, ` +
      `${(bytes / 1024 / 1024).toFixed(2)} MB, anchors OK`
  );
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});
