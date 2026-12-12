#!/usr/bin/env node
/**
 * Verify public/quran-search-index.json against the public Quran
 * Foundation API (api.quran.com/api/v4, no credentials) before ayah
 * page generation. See ayah-prerender-plan-2026-12-12.md §3.
 *
 * Checks:
 *  1. Arabic: every index row byte-identical to API `text_qpc_hafs`
 *     with the ayah-end marker stripped by the same rule the reader
 *     uses (stripQpcHafsEndMarker in src/utils/text.ts).
 *  2. English: every index row identical to API translation 20
 *     (Saheeh International, the site default) with footnote <sup>
 *     markup removed — i.e. exactly what AyahPage displays.
 *  3. Counts: 114 chapters, 6,236 ayahs, verse counts match
 *     server/chaptersCatalog.json, no empty fields, zero U+06DF.
 *
 * Exit code 1 on ANY Arabic mismatch (generation must not proceed).
 * English mismatches are reported and also exit 1 — investigate before
 * generating; never hand-edit Quran text or translation to force a pass.
 *
 * Usage: node scripts/verify-quran-index.mjs [--surah <id>]
 *   --surah limits the fetch/compare to one chapter (quick pilot check).
 *   Default verifies all 114 chapters (~150 paginated calls, paced).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const API_BASE = 'https://api.quran.com/api/v4';
const PER_PAGE = 50;
const TOTAL_CHAPTERS = 114;
const EXPECTED_ROWS = 6236;
const REQUEST_DELAY_MS = 120;
const MAX_ATTEMPTS = 5;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexPath = path.join(repoRoot, 'public', 'quran-search-index.json');
const catalogPath = path.join(repoRoot, 'server', 'chaptersCatalog.json');

const surahArg = process.argv.indexOf('--surah');
const onlySurah = surahArg >= 0 ? Number(process.argv[surahArg + 1]) : null;

/** Same rule as stripQpcHafsEndMarker in src/utils/text.ts. */
function stripQpcHafsEndMarker(text) {
  if (!text) return '';
  return text.replace(/[\s\u00A0]+[\u0660-\u0669]+$/, '');
}

/** Display form of a translation: footnote markers removed (stripHtmlTags). */
function displayTranslation(html) {
  return (html || '')
    .replace(/<sup[^>]*>.*?<\/sup>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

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

async function fetchChapter(chapterId) {
  const verses = [];
  let page = 1;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const url =
      `${API_BASE}/verses/by_chapter/${chapterId}` +
      `?fields=text_qpc_hafs&translations=20&per_page=${PER_PAGE}&page=${page}`;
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

async function main() {
  const rows = JSON.parse(readFileSync(indexPath, 'utf8'));
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  if (!Array.isArray(rows) || rows.length !== EXPECTED_ROWS) {
    throw new Error(`Index has ${Array.isArray(rows) ? rows.length : 'non-array'} rows, expected ${EXPECTED_ROWS}`);
  }
  const indexByKey = new Map(rows.map((r) => [r[0], r]));

  const chapters = onlySurah ? [onlySurah] : Array.from({ length: TOTAL_CHAPTERS }, (_, i) => i + 1);
  let arabicMatch = 0;
  let englishMatch = 0;
  let checked = 0;
  const arabicMismatch = [];
  const englishMismatch = [];
  const countMismatch = [];

  for (const chapterId of chapters) {
    const verses = await fetchChapter(chapterId);
    const expected = catalog.find((c) => c.id === chapterId)?.verses_count;
    if (expected !== undefined && verses.length !== expected) {
      countMismatch.push(`${chapterId}: API ${verses.length} vs catalog ${expected}`);
    }
    for (const v of verses) {
      const row = indexByKey.get(v.verse_key);
      if (!row) {
        arabicMismatch.push(`${v.verse_key}: missing from index`);
        continue;
      }
      checked += 1;
      const apiArabic = stripQpcHafsEndMarker(v.text_qpc_hafs);
      if (apiArabic === row[1]) arabicMatch += 1;
      else arabicMismatch.push(v.verse_key);

      const apiEnglish = displayTranslation(v.translations?.[0]?.text);
      if (apiEnglish === row[2]) englishMatch += 1;
      else englishMismatch.push(v.verse_key);
    }
    if (!onlySurah && (chapterId % 20 === 0 || chapterId === TOTAL_CHAPTERS)) {
      console.log(`  chapters 1–${chapterId} verified (${checked} ayahs)`);
    }
    await sleep(REQUEST_DELAY_MS);
  }

  const dotCount = (rows.map((r) => r[1]).join('').match(/\u06DF/g) || []).length;
  const empty = rows.filter((r) => !r[1] || !r[2]).length;

  console.log(`Checked ${checked} ayahs across ${chapters.length} chapter(s)`);
  console.log(`Arabic byte-match:  ${arabicMatch}/${checked}`);
  console.log(`English match:      ${englishMatch}/${checked} (translation 20, footnotes stripped)`);
  console.log(`U+06DF in index Arabic: ${dotCount} | empty fields: ${empty}`);
  if (countMismatch.length) console.log(`Verse-count mismatches: ${countMismatch.join('; ')}`);
  if (arabicMismatch.length) {
    console.log(`ARABIC MISMATCHES (${arabicMismatch.length}): ${arabicMismatch.slice(0, 20).join(', ')}`);
  }
  if (englishMismatch.length) {
    console.log(`ENGLISH MISMATCHES (${englishMismatch.length}): ${englishMismatch.slice(0, 20).join(', ')}`);
  }

  if (arabicMismatch.length || englishMismatch.length || countMismatch.length || dotCount || empty) {
    console.error('VERIFICATION FAILED — do not generate ayah pages from this index.');
    process.exit(1);
  }
  console.log('VERIFICATION PASSED');
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});
