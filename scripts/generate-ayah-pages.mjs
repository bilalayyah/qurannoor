#!/usr/bin/env node
/**
 * Generate static ayah pages into dist/ayah/<slug>/<n>/index.html by
 * cloning scripts/ayah-page-template.html (derived from a real Chromium
 * snapshot) and substituting per-ayah values from
 * public/quran-search-index.json. See ayah-prerender-plan-2026-12-12.md.
 *
 * Why: 6,144 ayah pages currently serve the SPA shell (zero Arabic in
 * raw HTML), so Google classes 4,799 as duplicates. Generated files
 * carry Arabic + English translation in raw HTML plus the
 * __prerender-data__ seed, so functions/_middleware.ts serves them
 * untouched as real snapshots. No middleware/sitemap change needed.
 *
 * Seed strategy (pilot-proven design): metadata keys (chapters, juzs,
 * recitations, translations) copied verbatim from a committed snapshot;
 * verses:by_key:<key>:20:7 constructed from the search index (Arabic =
 * verbatim text_qpc_hafs end-marker-stripped, English = Saheeh
 * International) plus the real `words` array reconstructed from
 * server/ayahWords.json (public-API harvest,
 * scripts/harvest-ayah-words.mjs; cross-validated field-by-field
 * against all 92 snapshot seeds). With words seeded, AyahCard renders
 * word buttons and AyahPage renders the Word by Word section on first
 * render — the template bakes exactly that markup (word Arabic =
 * text_qpc_hafs verbatim via getWordArabicText), so first-render
 * parity holds by construction. No all-8-translations or tafsir seed:
 * those sections render their unseeded first state (hidden / loading)
 * and fetch after hydration, exactly as on today's shell-served pages.
 *
 * Data integrity: run scripts/verify-quran-index.mjs first (byte-compare
 * vs public API). This generator is offline and deterministic; it never
 * edits Quran text. Any assertion failure aborts the build loudly.
 *
 * Usage:
 *   node scripts/generate-ayah-pages.mjs [--surah <id>] [--include-existing]
 * Default (Phase 2): all 114 chapters, skipping the 92 ayahs that
 * already have a committed snapshot under public/ — 6,144 generated
 * files, 6,236 total ayah files in dist/. --surah limits generation to
 * one chapter (debugging); --include-existing also generates snapshot
 * ayahs into dist/ (dist only; committed snapshots untouched) for
 * diffing generated vs Chromium snapshot of the same ayah.
 *
 * Per-ayah mushaf page numbers come from server/ayahPages.json
 * (one-time public-API harvest, scripts/harvest-ayah-pages.mjs).
 * Related/featured popular-section items are parsed from
 * POPULAR_SECTIONS in src/utils/slugs.ts and emitted with the exact
 * markup AyahPage renders, so first-render parity holds on popular
 * chapters too. Fonts are never touched: the template head (incl.
 * UthmanicHafs preload) is cloned verbatim from a snapshot and the
 * generator asserts font references match the reference snapshot.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REFERENCE_SNAPSHOT = 'public/ayah/al-fil/1/index.html';
const DEFAULT_TRANSLATION_ID = 20; // Saheeh International
const DEFAULT_RECITER_ID = 7; // Mishary Rashid al-Afasy

const args = process.argv.slice(2);
const surahArg = args.indexOf('--surah');
const onlyChapterId = surahArg >= 0 ? Number(args[surahArg + 1]) : null;
const includeExisting = args.includes('--include-existing');
const distDir = path.join(repoRoot, 'dist');

function fail(msg) {
  throw new Error(`generate-ayah-pages: ${msg}`);
}

/** Same rule as toSurahSlug in src/utils/slugs.ts. */
function toSurahSlug(nameSimple) {
  return nameSimple
    .toLowerCase()
    .replace(/['`’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function toArabicIndicDigits(num) {
  const digits = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
  return String(num).replace(/[0-9]/g, (ch) => digits[Number(ch)]);
}

function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Juz number for a verse, from server/juzsCatalog.json verse_mapping. */
function juzForVerse(juzsCatalog, chapter, ayah) {
  for (const juz of juzsCatalog) {
    const range = juz.verse_mapping?.[String(chapter)];
    if (!range) continue;
    const [start, end] = range.split('-').map(Number);
    if (ayah >= start && ayah <= (end ?? start)) return juz.juz_number;
  }
  fail(`no juz mapping for ${chapter}:${ayah}`);
}

// Markup patterns copied verbatim from committed snapshots
// (public/ayah/al-ikhlas/2/index.html nav + related items).
const relatedItem = (href, label, note) =>
  `<a class="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border px-4 py-2 text-xs font-medium hover:underline underline-offset-4" href="${href}" data-discover="true" style="border-color: var(--border-subtle); color: var(--accent-text);"><span>${escapeHtml(label)}</span>${
    note ? `<span style="color: var(--text-secondary);">· ${escapeHtml(note)}</span>` : ''
  }</a>`;
const featuredItem = (href, label) =>
  `<a class="inline-flex min-h-[44px] items-center gap-1.5 text-xs font-medium hover:underline underline-offset-4" href="${href}" data-discover="true" style="color: var(--accent-text);"><span>${escapeHtml(label)}</span><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-arrow-right h-3.5 w-3.5" aria-hidden="true"><path d="M5 12h14"></path><path d="m12 5 7 7-7 7"></path></svg></a>`;
const featuredSection = (items) =>
  items.length === 0
    ? ''
    : `<section class="rounded-2xl border p-5 flex flex-wrap items-center justify-between gap-3" style="background-color: var(--bg-surface); border-color: var(--border-subtle);"><span class="text-xs font-medium" style="color: var(--text-secondary);">Featured Passage Collection:</span><div class="flex flex-wrap gap-3">${items.join('')}</div></section>`;

// AyahCard word button + AyahPage Word by Word section markup, copied
// verbatim from committed snapshots (public/ayah/al-ikhlas/1/index.html).
// Word Arabic is text_qpc_hafs verbatim (getWordArabicText preference);
// fonts/classes are the snapshot's own — never altered here.
const wordButton = (word) =>
  `<button type="button" data-wbw-word="true" aria-label="Word: ${word.text_qpc_hafs} (${escapeHtml(word.translation?.text || '')})" class="inline cursor-pointer rounded border-0 p-0 m-0 transition-colors hover:bg-black/5 dark:hover:bg-white/10 focus:outline-none">${word.text_qpc_hafs}</button>`;
const wordByWordItem = (word) =>
  `<li class="rounded-xl border p-3 text-center" style="border-color: var(--border-subtle);"><p dir="rtl" lang="ar" translate="no" class="notranslate font-quran-uthmanic text-xl leading-relaxed" style="color: var(--text-primary);">${word.text_qpc_hafs}</p>${
    word.transliteration?.text
      ? `<p class="mt-1 text-xs italic" style="color: var(--text-secondary);">${escapeHtml(word.transliteration.text)}</p>`
      : ''
  }${
    word.translation?.text
      ? `<p class="text-xs font-medium" style="color: var(--text-primary);">${escapeHtml(word.translation.text)}</p>`
      : ''
  }</li>`;
const wordByWordSection = (ayah, words) =>
  `<section aria-label="Word by word" class="rounded-2xl border p-5 sm:p-6 space-y-4" style="background-color: var(--bg-surface); border-color: var(--border-subtle);"><div class="space-y-1"><h2 class="text-lg font-semibold tracking-tight" style="color: var(--text-primary);">Word by Word</h2><p class="text-xs leading-relaxed" style="color: var(--text-secondary);">Each word of Ayah ${ayah} with its transliteration and English meaning.</p></div><ul class="grid grid-cols-2 sm:grid-cols-3 gap-3">${words.map(wordByWordItem).join('')}</ul></section>`;

/**
 * Reconstruct API word objects from server/ayahWords.json tuples
 * [id, charType, text_qpc_hafs, text_uthmani, text_indopak,
 * text_uthmani_tajweed, text, translation, transliteration]
 * (null variant = identical to text_qpc_hafs). audio_url follows the
 * API pattern wbw/SSS_AAA_PPP.mp3 (null for the end marker);
 * line_number is omitted — the client never reads it.
 */
function reconstructWords(tuples, chapterId, ayah, pageNumber) {
  return tuples.map((t, j) => {
    const [id, charType, qpc, uthmani, indopak, tajweed, text, translation, transliteration] = t;
    return {
      id,
      position: j + 1,
      audio_url:
        charType === 1
          ? null
          : `wbw/${String(chapterId).padStart(3, '0')}_${String(ayah).padStart(3, '0')}_${String(j + 1).padStart(3, '0')}.mp3`,
      char_type_name: charType === 1 ? 'end' : 'word',
      text_qpc_hafs: qpc,
      text_uthmani: uthmani ?? qpc,
      text_indopak: indopak ?? qpc,
      text_uthmani_tajweed: tajweed ?? qpc,
      page_number: pageNumber,
      text: text ?? qpc,
      translation: { text: translation, language_name: 'english' },
      transliteration: { text: transliteration, language_name: 'english' },
    };
  });
}

/**
 * Parse POPULAR_SECTIONS from src/utils/slugs.ts (source of truth for
 * AyahPage related/featured items) without importing TS. Fails loudly
 * if the shape changes, rather than emitting a Related list that
 * differs from the client's first render.
 */
function parsePopularSections() {
  const src = readFileSync(path.join(repoRoot, 'src/utils/slugs.ts'), 'utf8');
  const start = src.indexOf('export const POPULAR_SECTIONS');
  if (start < 0) fail('POPULAR_SECTIONS not found in src/utils/slugs.ts');
  const block = src.slice(start);
  const items = [];
  const objectRe = /\{([^{}]*)\}/g;
  let m;
  while ((m = objectRe.exec(block)) !== null) {
    const body = m[1];
    const field = (name) => body.match(new RegExp(`${name}:\\s*'([^']*)'`))?.[1];
    const slug = field('slug');
    if (!slug) continue;
    const verseKeysRaw = body.match(/verseKeys:\s*\[([^\]]*)\]/)?.[1];
    items.push({
      slug,
      title: field('title'),
      subtitle: field('subtitle'),
      referenceLabel: field('referenceLabel'),
      type: field('type'),
      chapterId: Number(body.match(/chapterId:\s*(\d+)/)?.[1]),
      verseKeys: verseKeysRaw
        ? [...verseKeysRaw.matchAll(/'(\d+:\d+)'/g)].map((x) => x[1])
        : undefined,
    });
  }
  if (items.length !== 10) fail(`POPULAR_SECTIONS parsed ${items.length} items, expected 10`);
  for (const item of items) {
    if (!item.title || !item.subtitle || !item.referenceLabel || !item.type || !item.chapterId) {
      fail(`POPULAR_SECTIONS item ${item.slug} missing fields`);
    }
    if ((item.type === 'verse' || item.type === 'range') && !item.verseKeys?.length) {
      fail(`POPULAR_SECTIONS item ${item.slug} missing verseKeys`);
    }
  }
  return items;
}

/** Font <link> tags (preloads + font stylesheets) from an HTML head. */
function fontLinks(html) {
  return [...html.matchAll(/<link[^>]+>/g)]
    .map((x) => x[0])
    .filter((tag) => /as="font"|fonts\.googleapis\.com|fonts\.gstatic\.com|UthmanicHafs/.test(tag));
}
const navPrev = (slug, n) =>
  `<a class="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border px-4 py-2 text-sm font-medium tabular-nums" href="/ayah/${slug}/${n}" data-discover="true" style="background-color: var(--bg-surface); border-color: var(--border-subtle); color: var(--text-primary);"><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-chevron-left h-4 w-4" aria-hidden="true"><path d="m15 18-6-6 6-6"></path></svg><span>Ayah ${n}</span></a>`;
const navNext = (slug, n) =>
  `<a class="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border px-4 py-2 text-sm font-medium tabular-nums" href="/ayah/${slug}/${n}" data-discover="true" style="background-color: var(--bg-surface); border-color: var(--border-subtle); color: var(--text-primary);"><span>Ayah ${n}</span><svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-chevron-right h-4 w-4" aria-hidden="true"><path d="m9 18 6-6-6-6"></path></svg></a>`;

function main() {
  // --- Load inputs ---
  const rows = JSON.parse(readFileSync(path.join(repoRoot, 'public/quran-search-index.json'), 'utf8'));
  if (!Array.isArray(rows) || rows.length !== 6236) fail(`search index rows ${rows?.length}, expected 6236`);
  const indexByKey = new Map(rows.map((r) => [r[0], r]));

  const catalog = JSON.parse(readFileSync(path.join(repoRoot, 'server/chaptersCatalog.json'), 'utf8'));
  if (!Array.isArray(catalog) || catalog.length !== 114) {
    fail(`catalog chapters ${catalog?.length}, expected 114`);
  }
  const catalogTotal = catalog.reduce((sum, c) => sum + c.verses_count, 0);
  if (catalogTotal !== 6236) fail(`catalog verse total ${catalogTotal}, expected 6236`);
  const slugs = catalog.map((c) => toSurahSlug(c.name_simple));
  if (new Set(slugs).size !== 114) fail('chapter slugs are not unique');
  if (indexByKey.size !== 6236) fail(`search index unique keys ${indexByKey.size}, expected 6236`);

  const chapters = onlyChapterId
    ? catalog.filter((c) => c.id === onlyChapterId)
    : catalog;
  if (chapters.length === 0) fail(`chapter ${onlyChapterId} not in catalog`);

  // Per-ayah mushaf page numbers (offline mapping, harvested once from
  // the public API — scripts/harvest-ayah-pages.mjs). Validated fully
  // here so a corrupt mapping aborts the build instead of shipping
  // wrong "Page N" labels.
  const ayahPages = JSON.parse(readFileSync(path.join(repoRoot, 'server/ayahPages.json'), 'utf8')).pages;
  let mappedTotal = 0;
  for (const chapter of catalog) {
    const chapterPages = ayahPages?.[String(chapter.id)];
    if (!Array.isArray(chapterPages) || chapterPages.length !== chapter.verses_count) {
      fail(`ayahPages chapter ${chapter.id}: ${chapterPages?.length} entries, expected ${chapter.verses_count}`);
    }
    for (let i = 0; i < chapterPages.length; i += 1) {
      const page = chapterPages[i];
      if (!Number.isInteger(page) || page < 1 || page > 604) {
        fail(`ayahPages ${chapter.id}:${i + 1}: bad page ${page}`);
      }
      if (i > 0 && page < chapterPages[i - 1]) {
        fail(`ayahPages chapter ${chapter.id}: pages decrease at ayah ${i + 1}`);
      }
    }
    if (chapterPages[0] !== chapter.pages[0] || chapterPages.at(-1) !== chapter.pages[1]) {
      fail(
        `ayahPages chapter ${chapter.id}: range ${chapterPages[0]}-${chapterPages.at(-1)} ` +
          `vs catalog ${chapter.pages[0]}-${chapter.pages[1]}`
      );
    }
    mappedTotal += chapterPages.length;
  }
  if (mappedTotal !== 6236) fail(`ayahPages total ${mappedTotal}, expected 6236`);
  const anchors = { '1:1': 1, '2:255': 42, '114:6': 604 };
  for (const [key, expected] of Object.entries(anchors)) {
    const [cid, ayah] = key.split(':').map(Number);
    if (ayahPages[String(cid)][ayah - 1] !== expected) {
      fail(`ayahPages anchor ${key}: page ${ayahPages[String(cid)][ayah - 1]}, expected ${expected}`);
    }
  }

  // Per-ayah word-by-word tuples (offline harvest,
  // scripts/harvest-ayah-words.mjs). Validated fully here: structure,
  // counts, char types, zero U+06DF in text_qpc_hafs, and the word
  // character sequence reproducing the search-index Arabic
  // (whitespace aside — verse orthography joins a few forms that word
  // segmentation splits, e.g. 15:7). Corrupt data aborts the build.
  const ayahWords = JSON.parse(readFileSync(path.join(repoRoot, 'server/ayahWords.json'), 'utf8')).words;
  const stripWs = (s) => s.replace(/\s+/g, '');
  let wordsTotal = 0;
  for (const chapter of catalog) {
    const chapterWords = ayahWords?.[String(chapter.id)];
    if (!Array.isArray(chapterWords) || chapterWords.length !== chapter.verses_count) {
      fail(`ayahWords chapter ${chapter.id}: ${chapterWords?.length} ayahs, expected ${chapter.verses_count}`);
    }
    chapterWords.forEach((tuples, i) => {
      const verseKey = `${chapter.id}:${i + 1}`;
      if (!Array.isArray(tuples) || tuples.length < 2) {
        fail(`ayahWords ${verseKey}: ${tuples?.length} entries, expected >= 2`);
      }
      const seenIds = new Set();
      tuples.forEach((t, j) => {
        if (!Array.isArray(t) || t.length !== 9) fail(`ayahWords ${verseKey} word ${j}: bad tuple`);
        const [id, charType, qpc] = t;
        if (!Number.isInteger(id) || id < 1 || seenIds.has(id)) {
          fail(`ayahWords ${verseKey}: bad or duplicate word id ${id}`);
        }
        seenIds.add(id);
        const expectedType = j === tuples.length - 1 ? 1 : 0;
        if (charType !== expectedType) {
          fail(`ayahWords ${verseKey} word ${j}: charType ${charType}, expected ${expectedType}`);
        }
        if (!qpc || /[<>&]/.test(qpc)) fail(`ayahWords ${verseKey} word ${j}: bad text_qpc_hafs`);
        if (qpc.includes('\u06DF')) fail(`ayahWords ${verseKey} word ${j}: U+06DF in text_qpc_hafs`);
      });
      const joined = tuples
        .filter((t) => t[1] === 0)
        .map((t) => t[2])
        .join(' ');
      const indexArabic = indexByKey.get(verseKey)?.[1];
      if (!indexArabic || stripWs(joined) !== stripWs(indexArabic)) {
        fail(`ayahWords ${verseKey}: word text_qpc_hafs != search-index Arabic`);
      }
      wordsTotal += tuples.length - 1;
    });
  }
  if (wordsTotal !== 77429) fail(`ayahWords total words ${wordsTotal}, expected 77429`);

  const popularSections = parsePopularSections();

  const juzsCatalog = JSON.parse(readFileSync(path.join(repoRoot, 'server/juzsCatalog.json'), 'utf8'));

  let template = readFileSync(path.join(repoRoot, 'scripts/ayah-page-template.html'), 'utf8');
  // Strip the derivation comment (it names the placeholders literally).
  template = template.replace(/<!--[\s\S]*?-->\n/, '');

  // Metadata seed copied verbatim from a committed snapshot.
  const refHtml = readFileSync(path.join(repoRoot, REFERENCE_SNAPSHOT), 'utf8');
  // Font parity (user rule 2026-12-12: fonts stay exactly as they are):
  // template font preloads/stylesheets must be identical to the
  // reference snapshot's. Any drift aborts the build.
  const templateFonts = fontLinks(template);
  const referenceFonts = fontLinks(refHtml);
  if (JSON.stringify(templateFonts) !== JSON.stringify(referenceFonts)) {
    fail('template font links differ from reference snapshot — fonts must not change');
  }
  const seedMatch = refHtml.match(/<script id="__prerender-data__" type="application\/json">(.*?)<\/script>/s);
  if (!seedMatch) fail(`no __prerender-data__ seed in ${REFERENCE_SNAPSHOT}`);
  const refSeed = JSON.parse(seedMatch[1]);
  const metadataSeed = {};
  for (const key of ['chapters', 'juzs', 'recitations', 'translations']) {
    if (!refSeed[key]) fail(`reference seed missing "${key}"`);
    metadataSeed[key] = refSeed[key];
  }

  // Asset hashes from the just-built dist/index.html (hash rule: generated
  // pages must reference this build's bundles).
  const distIndex = readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const assetPatterns = [
    /\/assets\/index-[A-Za-z0-9_-]+\.js/,
    /\/assets\/jsx-runtime-[A-Za-z0-9_-]+\.js/,
    /\/assets\/createLucideIcon-[A-Za-z0-9_-]+\.js/,
    /\/assets\/index-[A-Za-z0-9_-]+\.css/,
  ];
  const assetMap = assetPatterns.map((re) => {
    const inDist = distIndex.match(re)?.[0];
    const inTemplate = template.match(re)?.[0];
    if (!inDist) fail(`asset ${re} not found in dist/index.html — run vite build first`);
    if (!inTemplate) fail(`asset ${re} not found in template`);
    return [inTemplate, inDist];
  });

  const jobs = chapters.flatMap((chapter) =>
    Array.from({ length: chapter.verses_count }, (_, i) => ({
      chapter,
      chapterId: chapter.id,
      slug: toSurahSlug(chapter.name_simple),
      ayah: i + 1,
    }))
  );
  let generated = 0;
  let generatedBytes = 0;
  let skipped = 0;
  const generatedPaths = new Set();
  for (const { chapter, chapterId, slug, ayah } of jobs) {
    const verseKey = `${chapterId}:${ayah}`;
    const row = indexByKey.get(verseKey);
    if (!row) fail(`search index missing ${verseKey}`);
    const [, arabic, english] = row;
    if (!arabic || !english) fail(`empty Arabic/English for ${verseKey}`);
    if (/[<>&]/.test(arabic)) fail(`Arabic for ${verseKey} contains HTML chars — refusing to embed`);

    const existingSnapshot = path.join(repoRoot, 'public/ayah', slug, String(ayah), 'index.html');
    if (!includeExisting && existsSync(existingSnapshot)) {
      skipped += 1;
      continue;
    }

    const juz = juzForVerse(juzsCatalog, chapterId, ayah);
    const pageNumber = ayahPages[String(chapterId)][ayah - 1];
    const title = `Surah ${chapter.name_simple} Ayah ${ayah} (${verseKey}) – QuranNoor`;
    const description =
      `Read and listen to Surah ${chapter.name_simple}, Ayah ${ayah} (${verseKey}) ` +
      `in authentic Uthmani Arabic script with English translation on QuranNoor.com.`;
    const canonicalUrl = `https://qurannoor.com/ayah/${slug}/${ayah}`;

    // JSON-LD constructed exactly as AyahPage + Breadcrumbs do.
    const pageJsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      name: title,
      description,
      url: canonicalUrl,
      mainEntity: {
        '@type': 'Quotation',
        text: arabic,
        inLanguage: 'ar',
        isPartOf: { '@type': 'Book', name: 'The Noble Quran' },
      },
    });
    const breadcrumbJsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://qurannoor.com/' },
        { '@type': 'ListItem', position: 2, name: 'Quran', item: 'https://qurannoor.com/quran' },
        {
          '@type': 'ListItem',
          position: 3,
          name: `Surah ${chapter.name_simple}`,
          item: `https://qurannoor.com/surah/${slug}`,
        },
        { '@type': 'ListItem', position: 4, name: `Ayah ${ayah}` },
      ],
    });
    if (pageJsonLd.includes('</script') || breadcrumbJsonLd.includes('</script')) {
      fail(`JSON-LD for ${verseKey} contains </script`);
    }

    const words = reconstructWords(
      ayahWords[String(chapterId)][ayah - 1],
      chapterId,
      ayah,
      pageNumber
    );
    const contentWords = words.filter((w) => w.char_type_name === 'word');

    const seed = {
      ...metadataSeed,
      [`verses:by_key:${verseKey}:${DEFAULT_TRANSLATION_ID}:${DEFAULT_RECITER_ID}`]: {
        verse: {
          verse_number: ayah,
          verse_key: verseKey,
          text_qpc_hafs: arabic,
          page_number: pageNumber,
          juz_number: juz,
          words,
          audio: {
            url:
              `https://verses.quran.com/Alafasy/mp3/` +
              `${String(chapterId).padStart(3, '0')}${String(ayah).padStart(3, '0')}.mp3`,
          },
          translations: [{ resource_id: DEFAULT_TRANSLATION_ID, text: english }],
        },
      },
    };
    // Same escaping as scripts/prerender.cjs seed embedding.
    const seedJson = JSON.stringify(seed).replace(/</g, '\\u003c');

    // Related items exactly as AyahPage relatedAyahs: prev/next, then
    // same-chapter POPULAR_SECTIONS (verse/range -> ayah links with
    // referenceLabel note; chapter -> /surah/<popular slug> with
    // subtitle note), deduped by href in order.
    const related = [];
    const relatedHrefs = new Set();
    const pushRelated = (href, label, note) => {
      if (relatedHrefs.has(href)) return;
      relatedHrefs.add(href);
      related.push(relatedItem(href, label, note));
    };
    if (ayah > 1) pushRelated(`/ayah/${slug}/${ayah - 1}`, `Ayah ${ayah - 1}`);
    if (ayah < chapter.verses_count) pushRelated(`/ayah/${slug}/${ayah + 1}`, `Ayah ${ayah + 1}`);
    for (const section of popularSections) {
      if (section.chapterId !== chapterId) continue;
      if (section.type === 'verse' || section.type === 'range') {
        for (const vk of section.verseKeys ?? []) {
          if (vk === verseKey) continue;
          const n = Number(vk.split(':')[1]);
          if (!Number.isInteger(n)) continue;
          pushRelated(`/ayah/${slug}/${n}`, section.title, section.referenceLabel);
        }
      } else if (section.type === 'chapter') {
        pushRelated(`/surah/${section.slug}`, section.title, section.subtitle);
      }
    }
    // Featured section exactly as AyahPage relatedPopular.
    const featured = popularSections
      .filter(
        (section) =>
          section.verseKeys?.includes(verseKey) ||
          (section.type === 'chapter' && section.chapterId === chapterId)
      )
      .map((section) =>
        featuredItem(
          section.type === 'chapter' ? `/surah/${section.slug}` : `/popular/${section.slug}`,
          section.title
        )
      );

    const values = {
      TITLE: escapeHtml(title),
      DESCRIPTION: escapeHtml(description),
      CANONICAL_URL: canonicalUrl,
      PAGE_JSONLD: pageJsonLd,
      BREADCRUMB_JSONLD: breadcrumbJsonLd,
      SEED_JSON: seedJson,
      SLUG: slug,
      CHAPTER_NAME: escapeHtml(chapter.name_simple),
      CHAPTER_NAME_ARABIC: chapter.name_arabic,
      CHAPTER_ID: String(chapterId),
      VERSES_COUNT: String(chapter.verses_count),
      AYAH_N: String(ayah),
      VERSE_KEY: verseKey,
      JUZ_N: String(juz),
      PAGE_N: String(pageNumber),
      // AyahCard first render with seeded words: one button per word
      // (each followed by a space, Fragment {' '}), then the end span.
      ARABIC_WORDS:
        contentWords.map((w) => `${wordButton(w)} `).join('') +
        `<span class="inline-block select-none px-1 text-[0.76em] font-normal" aria-label="Ayah ${ayah}" style="color: var(--gold);"> ﴿${toArabicIndicDigits(ayah)}﴾</span>`,
      TRANSLATION: escapeHtml(english),
      WORD_BY_WORD_SECTION: wordByWordSection(ayah, contentWords),
      RELATED_ITEMS: related.join(''),
      FEATURED_SECTION: featuredSection(featured),
      NAV_PREV: ayah > 1 ? navPrev(slug, ayah - 1) : '<div></div>',
      NAV_NEXT: ayah < chapter.verses_count ? navNext(slug, ayah + 1) : '<div></div>',
    };

    let html = template;
    for (const [key, value] of Object.entries(values)) {
      html = html.split(`{{${key}}}`).join(value);
    }
    for (const [from, to] of assetMap) {
      if (!html.includes(from)) fail(`template asset ${from} missing during generation`);
      html = html.split(from).join(to);
    }

    // Validation gate per file.
    if (html.includes('{{')) fail(`${verseKey}: unreplaced placeholder remains`);
    if (!html.includes(arabic)) fail(`${verseKey}: Arabic missing from generated HTML`);
    if (!html.includes(escapeHtml(english))) fail(`${verseKey}: translation missing`);
    if (!html.includes(`<link rel="canonical" href="${canonicalUrl}">`)) {
      fail(`${verseKey}: self-canonical missing`);
    }
    if (!html.includes('id="__prerender-data__"')) fail(`${verseKey}: seed marker missing`);
    if (!seedJson.includes('"words":')) fail(`${verseKey}: seed words missing`);
    if (!html.includes('<section aria-label="Word by word"')) {
      fail(`${verseKey}: Word by Word section missing`);
    }
    const buttonCount = (html.match(/data-wbw-word="true"/g) || []).length;
    if (buttonCount !== contentWords.length) {
      fail(`${verseKey}: ${buttonCount} word buttons, expected ${contentWords.length}`);
    }
    for (const word of contentWords) {
      if (!html.includes(word.text_qpc_hafs)) {
        fail(`${verseKey}: word ${word.id} text_qpc_hafs missing from HTML`);
      }
    }
    if (!html.includes(`<title>${escapeHtml(title)}</title>`)) fail(`${verseKey}: title mismatch`);

    const outPath = path.join(distDir, 'ayah', slug, String(ayah), 'index.html');
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, html, 'utf8');
    generated += 1;
    generatedBytes += Buffer.byteLength(html);
    generatedPaths.add(outPath);
    if (onlyChapterId) {
      console.log(`  generated /ayah/${slug}/${ayah} (${Buffer.byteLength(html)} bytes)`);
    }
  }

  // End-of-run count validation: no missing, no duplicates.
  if (generatedPaths.size !== generated) {
    fail(`generated path duplicates: ${generated} files, ${generatedPaths.size} unique paths`);
  }
  const expectedGenerated = includeExisting ? jobs.length : jobs.length - skipped;
  if (generated !== expectedGenerated) {
    fail(`generated ${generated}, expected ${expectedGenerated}`);
  }
  if (!onlyChapterId && !includeExisting && (generated !== 6144 || skipped !== 92)) {
    fail(`full run generated ${generated} / skipped ${skipped}, expected 6144 / 92`);
  }
  // Every ayah of the selected chapters must now exist in dist (either
  // generated here or copied from the committed snapshot by vite).
  let distAyahFiles = 0;
  const ayahDistDir = path.join(distDir, 'ayah');
  for (const slugDir of readdirSync(ayahDistDir, { withFileTypes: true })) {
    if (!slugDir.isDirectory()) continue;
    for (const ayahDir of readdirSync(path.join(ayahDistDir, slugDir.name), {
      withFileTypes: true,
    })) {
      if (ayahDir.isDirectory() && existsSync(path.join(ayahDistDir, slugDir.name, ayahDir.name, 'index.html'))) {
        distAyahFiles += 1;
      }
    }
  }
  if (!onlyChapterId && distAyahFiles !== 6236) {
    fail(`dist ayah files ${distAyahFiles}, expected 6236`);
  }
  for (const { slug, ayah } of jobs) {
    if (!existsSync(path.join(distDir, 'ayah', slug, String(ayah), 'index.html'))) {
      fail(`missing dist ayah file /ayah/${slug}/${ayah}`);
    }
  }

  console.log(
    `generate-ayah-pages: ${onlyChapterId ? `chapter ${onlyChapterId}` : 'all 114 chapters'} — ` +
      `${generated} generated (${(generatedBytes / 1024 / 1024).toFixed(1)} MB, ` +
      `avg ${generated ? Math.round(generatedBytes / generated / 1024) : 0} KB), ` +
      `${skipped} skipped (existing snapshot), ${distAyahFiles} total ayah files in dist`
  );
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
