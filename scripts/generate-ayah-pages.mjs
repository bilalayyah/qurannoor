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
 * International). The seed verse intentionally has NO words array:
 * AyahCard then renders the plain-Arabic fallback, which is exactly
 * what the template bakes in — first-render parity by construction.
 * No all-8-translations or tafsir seed: those sections render their
 * unseeded first state (hidden / loading) and fetch after hydration,
 * exactly as on today's shell-served pages.
 *
 * Known content difference vs Chromium snapshots: Word-by-Word section
 * does not appear on generated pages (seeded verse is final; AyahPage
 * does not refetch when seeded). All-8 translations + tafsir still
 * load post-hydration. See pilot report / Phase 2 decision.
 *
 * Data integrity: run scripts/verify-quran-index.mjs first (byte-compare
 * vs public API). This generator is offline and deterministic; it never
 * edits Quran text. Any assertion failure aborts the build loudly.
 *
 * Usage:
 *   node scripts/generate-ayah-pages.mjs [--surah <id>] [--include-existing]
 * Default (pilot): Surah 105 (Al-Fil) only, skipping ayahs that already
 * have a committed snapshot under public/. --include-existing also
 * generates those into dist/ (dist only; committed snapshots untouched)
 * for diffing generated vs Chromium snapshot of the same ayah.
 * Phase 2 will widen the default to all chapters — see TODOs below.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PILOT_CHAPTER_ID = 105; // Al-Fil, 5 ayahs (user picked a small surah)
const REFERENCE_SNAPSHOT = 'public/ayah/al-fil/1/index.html';
const DEFAULT_TRANSLATION_ID = 20; // Saheeh International
const DEFAULT_RECITER_ID = 7; // Mishary Rashid al-Afasy

const args = process.argv.slice(2);
const surahArg = args.indexOf('--surah');
const chapterId = surahArg >= 0 ? Number(args[surahArg + 1]) : PILOT_CHAPTER_ID;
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
const relatedItem = (href, label) =>
  `<a class="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border px-4 py-2 text-xs font-medium hover:underline underline-offset-4" href="${href}" data-discover="true" style="border-color: var(--border-subtle); color: var(--accent-text);"><span>${label}</span></a>`;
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
  const chapter = catalog.find((c) => c.id === chapterId);
  if (!chapter) fail(`chapter ${chapterId} not in catalog`);
  const slug = toSurahSlug(chapter.name_simple);

  // TODO(Phase 2): per-ayah mushaf page mapping data file (one-time public
  // API harvest, committed). Until then only single-page chapters can be
  // generated with exact AyahCard "Page N" parity.
  if (!Array.isArray(chapter.pages) || chapter.pages[0] !== chapter.pages[1]) {
    fail(
      `chapter ${chapterId} spans pages ${chapter.pages}; per-ayah page mapping not yet available (Phase 2)`
    );
  }
  const pageNumber = chapter.pages[0];

  // TODO(Phase 2): related-ayah popular-section items (POPULAR_SECTIONS in
  // src/utils/slugs.ts) are not generated yet. Fail loudly rather than
  // ship a Related list that differs from the client's first render.
  const slugsSrc = readFileSync(path.join(repoRoot, 'src/utils/slugs.ts'), 'utf8');
  const popularBlock = slugsSrc.slice(slugsSrc.indexOf('POPULAR_SECTIONS'));
  const popularChapterIds = new Set(
    [...popularBlock.matchAll(/chapterId:\s*(\d+)/g)].map((m) => Number(m[1]))
  );
  if (popularChapterIds.has(chapterId)) {
    fail(`chapter ${chapterId} has POPULAR_SECTIONS related items; generator does not emit them yet (Phase 2)`);
  }

  const juzsCatalog = JSON.parse(readFileSync(path.join(repoRoot, 'server/juzsCatalog.json'), 'utf8'));

  let template = readFileSync(path.join(repoRoot, 'scripts/ayah-page-template.html'), 'utf8');
  // Strip the derivation comment (it names the placeholders literally).
  template = template.replace(/<!--[\s\S]*?-->\n/, '');

  // Metadata seed copied verbatim from a committed snapshot.
  const refHtml = readFileSync(path.join(repoRoot, REFERENCE_SNAPSHOT), 'utf8');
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

  let generated = 0;
  let skipped = 0;
  for (let ayah = 1; ayah <= chapter.verses_count; ayah += 1) {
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

    const seed = {
      ...metadataSeed,
      [`verses:by_key:${verseKey}:${DEFAULT_TRANSLATION_ID}:${DEFAULT_RECITER_ID}`]: {
        verse: {
          verse_number: ayah,
          verse_key: verseKey,
          text_qpc_hafs: arabic,
          page_number: pageNumber,
          juz_number: juz,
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

    const related = [];
    if (ayah > 1) related.push(relatedItem(`/ayah/${slug}/${ayah - 1}`, `Ayah ${ayah - 1}`));
    if (ayah < chapter.verses_count) {
      related.push(relatedItem(`/ayah/${slug}/${ayah + 1}`, `Ayah ${ayah + 1}`));
    }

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
      AYAH_N_ARABIC: toArabicIndicDigits(ayah),
      VERSE_KEY: verseKey,
      JUZ_N: String(juz),
      PAGE_N: String(pageNumber),
      ARABIC: arabic,
      TRANSLATION: escapeHtml(english),
      RELATED_ITEMS: related.join(''),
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
    if (!html.includes(`<title>${escapeHtml(title)}</title>`)) fail(`${verseKey}: title mismatch`);

    const outPath = path.join(distDir, 'ayah', slug, String(ayah), 'index.html');
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, html, 'utf8');
    generated += 1;
    console.log(`  generated /ayah/${slug}/${ayah} (${Buffer.byteLength(html)} bytes)`);
  }

  console.log(
    `generate-ayah-pages: chapter ${chapterId} (${chapter.name_simple}) — ` +
      `${generated} generated, ${skipped} skipped (existing snapshot)`
  );
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
