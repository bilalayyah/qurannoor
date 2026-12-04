#!/usr/bin/env node
/**
 * Generate public/sitemap.xml — audit H3 (2026-12-04).
 *
 * The sitemap used to be a hand-maintained static file listing only 274
 * URLs (92 of 6,236 ayah pages). This script regenerates it with EVERY
 * ayah URL (6,236) plus the existing curated URLs, for a total of 6,418.
 *
 * SOURCE OF TRUTH: server/chaptersCatalog.json (114 chapters, id +
 * name_simple + verses_count). Canonical slugs are derived with the same
 * slugify as src/utils/slugs.ts toSurahSlug (lowercase, strip apostrophes,
 * non-alphanumerics -> '-'), and the script ABORTS if the 114 derived
 * slugs do not match the canonical slugs already in the sitemap's
 * /surah/* entries — a mismatch means the slug logic drifted and the
 * generated ayah URLs would 404.
 *
 * IDEMPOTENT + PRESERVING: the existing 274 entries are kept byte-for-byte
 * (order, lastmod, changefreq, priority untouched); only the missing ayah
 * URLs are appended before </urlset>, sorted by surah id then ayah number,
 * with lastmod = today, changefreq monthly, priority 0.8 (matching the
 * existing ayah entries). Re-running changes nothing when nothing is missing.
 *
 * WHY NOT PRERENDER ALL 6,236 AYAH PAGES: a snapshot is ~200 KB, so
 * 6,236 snapshots would be ~1.2 GB of committed files. The non-prerendered
 * ayah pages are served by the SPA shell with per-ayah title/description/
 * canonical/JSON-LD injected by functions/_middleware.ts (GSC Option C +
 * audit M1), so they resolve 200 with unique raw-HTML metadata without a
 * snapshot. The sitemap is for discovery; the prerender route list is the
 * curated 274 in scripts/prerender-routes.json (scripts/prerender.cjs
 * reads that file, NOT the sitemap, since 2026-12-04).
 *
 * CI: .github/workflows/ci.yml validates this file — non-ayah URLs must
 * have a prerendered file, ayah URLs are validated against
 * server/chaptersCatalog.json (exact slug + verse range).
 *
 * Usage: node scripts/generate-sitemap.mjs  (or: npm run sitemap)
 * Exit code is non-zero on any validation failure; the file is only
 * written when everything checks out.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const REPO_ROOT = path.resolve(__dirname, '..');
const SITEMAP_PATH = path.join(REPO_ROOT, 'public', 'sitemap.xml');
const CATALOG_PATH = path.join(REPO_ROOT, 'server', 'chaptersCatalog.json');
const SITE_ORIGIN = 'https://qurannoor.com';
const LASTMOD = new Date().toISOString().slice(0, 10);

// Mirror of src/utils/slugs.ts toSurahSlug — keep in sync.
function toSurahSlug(nameSimple) {
  return nameSimple
    .toLowerCase()
    .replace(/['`’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function main() {
  const xml = fs.readFileSync(SITEMAP_PATH, 'utf8');
  const existingLocs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
  const existingSet = new Set(existingLocs);
  if (existingLocs.length !== existingSet.size) {
    throw new Error(`sitemap has duplicate <loc> entries (${existingLocs.length} locs, ${existingSet.size} unique)`);
  }

  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  if (!Array.isArray(catalog) || catalog.length !== 114) {
    throw new Error(`chaptersCatalog.json must list 114 chapters, found ${catalog.length}`);
  }

  // Cross-check derived slugs against the sitemap's own /surah/* entries.
  const sitemapSurahSlugs = new Set(
    existingLocs
      .filter((l) => l.startsWith(`${SITE_ORIGIN}/surah/`))
      .map((l) => l.slice(`${SITE_ORIGIN}/surah/`.length)),
  );
  if (sitemapSurahSlugs.size !== 114) {
    throw new Error(`sitemap must contain 114 /surah/* slugs, found ${sitemapSurahSlugs.size}`);
  }
  const slugsById = new Map();
  let totalVerses = 0;
  for (const ch of catalog) {
    if (!Number.isInteger(ch.id) || ch.id < 1 || ch.id > 114) {
      throw new Error(`bad chapter id in catalog: ${JSON.stringify(ch.id)}`);
    }
    if (!Number.isInteger(ch.verses_count) || ch.verses_count < 1) {
      throw new Error(`bad verses_count for chapter ${ch.id}`);
    }
    const slug = toSurahSlug(ch.name_simple);
    if (!sitemapSurahSlugs.has(slug)) {
      throw new Error(`derived slug '${slug}' for chapter ${ch.id} (${ch.name_simple}) is not in the sitemap's /surah/* entries — slug logic drifted, aborting`);
    }
    slugsById.set(ch.id, slug);
    totalVerses += ch.verses_count;
  }
  if (totalVerses !== 6236) {
    throw new Error(`catalog verse total is ${totalVerses}, expected 6236 — aborting`);
  }

  // Every ayah URL; append only the missing ones.
  const missing = [];
  for (const ch of catalog) {
    const slug = slugsById.get(ch.id);
    for (let n = 1; n <= ch.verses_count; n += 1) {
      const loc = `${SITE_ORIGIN}/ayah/${slug}/${n}`;
      if (!existingSet.has(loc)) missing.push(loc);
    }
  }

  if (missing.length === 0) {
    console.log(`sitemap already complete: ${existingLocs.length} URLs (6,236 ayah pages listed) — nothing to do.`);
    return;
  }

  const entries = missing
    .map(
      (loc) =>
        `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${LASTMOD}</lastmod>\n    <changefreq>monthly</changefreq>\n    <priority>0.8</priority>\n  </url>`,
    )
    .join('\n');
  if (!xml.includes('</urlset>')) throw new Error('sitemap.xml has no </urlset> closing tag');
  const next = xml.replace('</urlset>', `${entries}\n</urlset>`);
  fs.writeFileSync(SITEMAP_PATH, next, 'utf8');

  // Verify the write: re-parse and recount.
  const after = fs.readFileSync(SITEMAP_PATH, 'utf8');
  const afterLocs = [...after.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
  const ayahCount = afterLocs.filter((l) => l.includes('/ayah/')).length;
  if (afterLocs.length !== existingLocs.length + missing.length) {
    throw new Error('post-write URL count mismatch — sitemap may be corrupt, inspect manually');
  }
  if (ayahCount !== 6236) {
    throw new Error(`post-write ayah URL count is ${ayahCount}, expected 6236`);
  }
  console.log(`sitemap: +${missing.length} ayah URLs -> ${afterLocs.length} total (${ayahCount} ayah pages), lastmod ${LASTMOD}`);
}

main();
