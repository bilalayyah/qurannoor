#!/usr/bin/env node
/**
 * One-time harvest of per-ayah mushaf page numbers from the public
 * Quran Foundation API (api.quran.com/api/v4, no credentials), written
 * to server/ayahPages.json for offline use by
 * scripts/generate-ayah-pages.mjs. Re-run only if the mushaf pagination
 * source ever changes; the generator never calls the API at build time.
 *
 * Validation before writing: 114 chapters, 6,236 ayahs, verse counts
 * match server/chaptersCatalog.json, page numbers are integers in
 * 1..604, non-decreasing within each chapter, each chapter's first/last
 * page matches the catalog `pages` range, and known anchors hold
 * (1:1 -> 1, 2:255 -> 42, 114:6 -> 604). Any failure aborts without
 * writing.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const API_BASE = 'https://api.quran.com/api/v4';
const PER_PAGE = 50;
const REQUEST_DELAY_MS = 120;
const MAX_ATTEMPTS = 5;
const ANCHORS = { '1:1': 1, '2:255': 42, '114:6': 604 };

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

async function fetchChapterPages(chapterId) {
  const verses = [];
  let page = 1;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const url =
      `${API_BASE}/verses/by_chapter/${chapterId}` +
      `?fields=page_number&per_page=${PER_PAGE}&page=${page}`;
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
  const catalog = JSON.parse(readFileSync(path.join(repoRoot, 'server/chaptersCatalog.json'), 'utf8'));
  if (!Array.isArray(catalog) || catalog.length !== 114) {
    throw new Error(`catalog chapters ${catalog?.length}, expected 114`);
  }

  const pages = {};
  let total = 0;
  for (const chapter of catalog) {
    const verses = await fetchChapterPages(chapter.id);
    if (verses.length !== chapter.verses_count) {
      throw new Error(
        `chapter ${chapter.id}: API ${verses.length} verses vs catalog ${chapter.verses_count}`
      );
    }
    const chapterPages = verses.map((v, i) => {
      const expectedKey = `${chapter.id}:${i + 1}`;
      if (v.verse_key !== expectedKey) {
        throw new Error(`chapter ${chapter.id}: verse ${i + 1} key ${v.verse_key}, expected ${expectedKey}`);
      }
      if (!Number.isInteger(v.page_number) || v.page_number < 1 || v.page_number > 604) {
        throw new Error(`${expectedKey}: bad page_number ${v.page_number}`);
      }
      return v.page_number;
    });
    for (let i = 1; i < chapterPages.length; i += 1) {
      if (chapterPages[i] < chapterPages[i - 1]) {
        throw new Error(`chapter ${chapter.id}: page numbers decrease at ayah ${i + 1}`);
      }
    }
    if (chapterPages[0] !== chapter.pages[0] || chapterPages.at(-1) !== chapter.pages[1]) {
      throw new Error(
        `chapter ${chapter.id}: harvested pages ${chapterPages[0]}-${chapterPages.at(-1)} ` +
          `vs catalog ${chapter.pages[0]}-${chapter.pages[1]}`
      );
    }
    pages[String(chapter.id)] = chapterPages;
    total += chapterPages.length;
    if (chapter.id % 20 === 0 || chapter.id === 114) {
      console.log(`  chapters 1-${chapter.id} harvested (${total} ayahs)`);
    }
    await sleep(REQUEST_DELAY_MS);
  }

  if (total !== 6236) throw new Error(`total ayahs ${total}, expected 6236`);
  for (const [key, expected] of Object.entries(ANCHORS)) {
    const [chapterId, ayah] = key.split(':').map(Number);
    const actual = pages[String(chapterId)][ayah - 1];
    if (actual !== expected) throw new Error(`anchor ${key}: page ${actual}, expected ${expected}`);
  }

  const lines = [
    '{',
    '  "source": "api.quran.com/api/v4 verses/by_chapter fields=page_number (public, no credentials)",',
    '  "note": "Per-ayah mushaf page numbers, chapter id -> array indexed by ayah-1. Regenerate with scripts/harvest-ayah-pages.mjs; do not hand-edit.",',
    '  "pages": {',
    ...catalog.map(
      (chapter, i) =>
        `    "${chapter.id}": [${pages[String(chapter.id)].join(',')}]${i < catalog.length - 1 ? ',' : ''}`
    ),
    '  }',
    '}',
    '',
  ];
  const outPath = path.join(repoRoot, 'server/ayahPages.json');
  writeFileSync(outPath, lines.join('\n'), 'utf8');
  console.log(`Wrote ${outPath}: 114 chapters, ${total} ayahs, anchors OK`);
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});
