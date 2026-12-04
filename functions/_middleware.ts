// Pages Functions middleware — audit M-2 (true HTTP 404s) + M-4 (301 normalisation).
//
// - Lowercases the path and strips trailing slashes (except root) with a single 301.
// - Returns a real HTTP 404 status for unmatched routes and invalid slugs, serving
//   the SPA shell body (via context.next(), which already serves index.html for
//   unmatched paths) so the client-side NotFoundPage UI still renders.
// - Valid routes, /api/*, and static assets pass through untouched (status preserved).
// - Also applies the H-2 security headers to every response, including /api/*
//   Function responses (public/_headers does not reliably cover Functions).
// - Serves prerendered HTML (public/<path>/index.html) directly via
//   env.ASSETS for valid canonical routes. Pages would otherwise 308-redirect
//   the no-slash URL to the slash URL for a directory index, which loops
//   against the M-4 slash-strip 301 above (loop found live 2026-11-19:
//   /surah/al-baqarah <-> /surah/al-baqarah/). Routes without a prerendered
//   file (user pages) fall through to the SPA shell. The home route '/' is
//   served the same way from public/__home__/index.html (Cache-Control:
//   public, max-age=1800, must-revalidate); /__home__/ itself 301s to '/'.
// - L-1: numeric chapter ids and non-canonical alias slugs 301 to the
//   canonical slug (/surah/2 -> /surah/al-baqarah). L-2: /qibla, /privacy,
//   /terms 301 to their canonical pages. L-3: /search and /bookmarks get
//   X-Robots-Tag: noindex + Cache-Control: no-store.
// - GSC Issue 2 (2026-11-26): legacy bare-numeric URLs /<n>[/<m>[-<k>]]
//   301 to their canonical surah/ayah pages; invalid ones keep the M-2 404.
// - GSC Option C (2026-11-26): ayah pages without a prerendered file get
//   per-ayah <title>/description/canonical injected into the SPA shell
//   head, so the raw HTML is unique per ayah URL instead of byte-identical.
//
// Valid slugs are embedded statically (derived 2026-11-18 from the route
// definitions in src/App.tsx, the 186 sitemap URLs in public/sitemap.xml, the
// slug aliases in src/utils/slugs.ts, and verse counts in
// server/chaptersCatalog.json). The client also resolves numeric chapter ids
// (/surah/2) and alias slugs (/surah/fatihah, /surah/yaseen, ...), but those
// are 301-redirected to the canonical slug below (L-1) instead of being
// served — 404ing them would break working client routes, serving them
// would duplicate content.
// /qibla, /privacy and /terms 301 to their canonical pages (L-2); they
// remain in EXACT_ROUTES only as a fallback.

const SECURITY_HEADERS: Record<string, string> = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self), payment=(), usb=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' https://pagead2.googlesyndication.com https://*.adtrafficquality.google; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com https://verses.quran.foundation; img-src 'self' data: blob: https://pagead2.googlesyndication.com https://*.googlesyndication.com https://googleads.g.doubleclick.net https://*.adtrafficquality.google; media-src 'self' https://verses.quran.com https://verses.quran.foundation https://download.quranicaudio.com https://mirrors.quranicaudio.com; connect-src 'self' https://api.quran.com https://apis.quran.foundation https://apis-prelive.quran.foundation https://oauth2.quran.foundation https://prelive-oauth2.quran.foundation https://verses.quran.foundation https://verses.quran.com https://api.aladhan.com https://api.bigdatacloud.net https://nominatim.openstreetmap.org https://ipapi.co https://ipwho.is https://get.geojs.io https://formsubmit.co https://pagead2.googlesyndication.com https://googleads.g.doubleclick.net https://*.adtrafficquality.google; frame-src https://googleads.g.doubleclick.net https://*.googlesyndication.com https://*.adtrafficquality.google https://www.google.com; worker-src 'self'; manifest-src 'self'; form-action 'self' https://formsubmit.co; frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
  // Phase 2 (2026-12-04, audit M3): AdSense's sodar call
  // (https://ep1.adtrafficquality.google/getconfig/sodar) was blocked by
  // the CSP on every page. *.adtrafficquality.google is allowlisted in
  // connect-src AND script-src AND frame-src (the CMP Dec 2 fix showed
  // sodar needs all three) AND img-src (the sodar tracking pixel is an
  // image load — found by the real-browser probe, 2026-12-04). The probe
  // also showed the AdSense flow framing https://www.google.com/, so
  // frame-src allowlists that too. Keep in sync with public/_headers.
};

// Verse counts per chapter id (1..114), from server/chaptersCatalog.json.
const SURAH_VERSE_COUNTS: number[] = [
  7, 286, 200, 176, 120, 165, 206, 75, 129, 109, 123, 111, 43, 52, 99, 128,
  111, 110, 98, 135, 112, 78, 118, 64, 77, 227, 93, 88, 69, 60, 34, 30, 73,
  54, 45, 83, 182, 88, 75, 85, 54, 53, 89, 59, 37, 35, 38, 29, 18, 45, 60,
  49, 62, 55, 78, 96, 29, 22, 24, 13, 14, 11, 11, 18, 12, 12, 30, 52, 52,
  44, 28, 28, 20, 56, 40, 31, 50, 40, 46, 42, 29, 19, 36, 25, 22, 17, 19,
  26, 30, 20, 15, 21, 11, 8, 8, 19, 5, 8, 8, 11, 11, 8, 3, 9, 5, 4, 7, 3,
  6, 3, 5, 4, 5, 6,
];

// Canonical surah slugs (from the sitemap) + every alias the client resolves
// (src/utils/slugs.ts SLUG_ALIASES), mapped to chapter id.
const SURAH_SLUG_TO_ID: Record<string, number> = {
  'abasa': 80, 'ad-duhaa': 93, 'ad-dukhan': 44, 'adh-dhariyat': 51, 'adiyat': 100,
  'ahqaf': 46, 'ahzab': 33, 'al-adiyat': 100, 'al-ahqaf': 46, 'al-ahzab': 33,
  'al-ala': 87, 'al-alaq': 96, 'al-anam': 6, 'al-anbiya': 21, 'al-anbya': 21,
  'al-anfal': 8, 'al-ankabut': 29, 'al-araf': 7, 'al-asr': 103, 'al-balad': 90,
  'al-baqara': 2, 'al-baqarah': 2, 'al-bayyinah': 98, 'al-buruj': 85, 'al-fajr': 89,
  'al-falaq': 113, 'al-fath': 48, 'al-fatiha': 1, 'al-fatihah': 1, 'al-fil': 105,
  'al-furqan': 25, 'al-ghashiyah': 88, 'al-hadid': 57, 'al-hajj': 22, 'al-haqqah': 69,
  'al-hashr': 59, 'al-hijr': 15, 'al-hujurat': 49, 'al-humazah': 104, 'al-ikhlas': 112,
  'al-imran': 3, 'al-infitar': 82, 'al-insan': 76, 'al-inshiqaq': 84, 'al-isra': 17,
  'al-jathiyah': 45, 'al-jinn': 72, 'al-jumuah': 62, 'al-kafirun': 109, 'al-kahf': 18,
  'al-kawthar': 108, 'al-layl': 92, 'al-maarij': 70, 'al-maidah': 5, 'al-masad': 111,
  'al-maun': 107, 'al-muddaththir': 74, 'al-mujadila': 58, 'al-mulk': 67,
  'al-muminun': 23, 'al-mumtahanah': 60, 'al-munafiqun': 63, 'al-mursalat': 77,
  'al-mutaffifin': 83, 'al-muzzammil': 73, 'al-qadr': 97, 'al-qalam': 68,
  'al-qamar': 54, 'al-qariah': 101, 'al-qasas': 28, 'al-qiyamah': 75, 'al-waqiah': 56,
  'ala': 87, 'alaq': 96, 'ali-imran': 3, 'an-naba': 78, 'an-nahl': 16,
  'an-najm': 53, 'an-naml': 27, 'an-nas': 114, 'an-nasr': 110, 'an-naziat': 79,
  'an-nisa': 4, 'an-nur': 24, 'anam': 6, 'anbiya': 21, 'anfal': 8, 'ankabut': 29,
  'ar-rad': 13, 'ar-rahman': 55, 'ar-rum': 30, 'araf': 7, 'as-saf': 61,
  'as-saffat': 37, 'as-sajdah': 32, 'ash-shams': 91, 'ash-sharh': 94,
  'ash-shuara': 26, 'ash-shuraa': 42, 'asr': 103, 'at-taghabun': 64, 'at-tahrim': 66,
  'at-takathur': 102, 'at-takwir': 81, 'at-talaq': 65, 'at-tariq': 86,
  'at-tawbah': 9, 'at-tin': 95, 'at-tur': 52, 'az-zalzalah': 99, 'az-zukhruf': 43,
  'az-zumar': 39, 'balad': 90, 'baqarah': 2, 'bayyinah': 98, 'buruj': 85,
  'dhariyat': 51, 'duha': 93, 'dukhan': 44, 'fajr': 89, 'falaq': 113, 'fath': 48,
  'fatihah': 1, 'fatir': 35, 'fil': 105, 'furqan': 25, 'fussilat': 41, 'ghafir': 40,
  'ghashiyah': 88, 'hadid': 57, 'hajj': 22, 'haqqah': 69, 'hashr': 59, 'hijr': 15,
  'hud': 11, 'hujurat': 49, 'humazah': 104, 'ibrahim': 14, 'ikhlas': 112,
  'infitar': 82, 'insan': 76, 'inshiqaq': 84, 'isra': 17, 'jathiyah': 45,
  'jinn': 72, 'jumuah': 62, 'kafirun': 109, 'kahf': 18, 'kawthar': 108, 'layl': 92,
  'luqman': 31, 'maarij': 70, 'maidah': 5, 'maryam': 19, 'masad': 111,
  'maun': 107, 'muddaththir': 74, 'muhammad': 47, 'mujadila': 58, 'mulk': 67,
  'muminun': 23, 'mumtahanah': 60, 'munafiqun': 63, 'mursalat': 77,
  'mutaffifin': 83, 'muzzammil': 73, 'naba': 78, 'nahl': 16, 'najm': 53,
  'naml': 27, 'nas': 114, 'nasr': 110, 'naziat': 79, 'nisa': 4, 'nuh': 71,
  'nur': 24, 'qadr': 97, 'qaf': 50, 'qalam': 68, 'qamar': 54, 'qariah': 101,
  'qasas': 28, 'qiyamah': 75, 'quraysh': 106, 'rad': 13, 'rahman': 55, 'rum': 30,
  'saba': 34, 'sad': 38, 'saff': 61, 'saffat': 37, 'sajdah': 32, 'shams': 91,
  'sharh': 94, 'shuara': 26, 'shura': 42, 'surah-yaseen': 36, 'taghabun': 64,
  'taha': 20, 'tahrim': 66, 'takathur': 102, 'takwir': 81, 'talaq': 65,
  'tariq': 86, 'tawbah': 9, 'tin': 95, 'tur': 52, 'waqiah': 56, 'ya-sin': 36,
  'yaseen': 36, 'yasin': 36, 'yunus': 10, 'yusuf': 12, 'zalzalah': 99,
  'zukhruf': 43, 'zumar': 39,
};

// Canonical slug per chapter id (1..114), inverted from SURAH_SLUG_TO_ID
// using the 114 canonical slugs in public/sitemap.xml (verified 2026-11-19:
// every sitemap slug is in the map, ids 1..114 covered exactly once).
// L-1 redirects numeric ids and alias slugs to these.
const SURAH_ID_TO_CANONICAL_SLUG: Record<number, string> = {
  1: 'al-fatihah', 2: 'al-baqarah', 3: 'ali-imran', 4: 'an-nisa',
  5: 'al-maidah', 6: 'al-anam', 7: 'al-araf', 8: 'al-anfal',
  9: 'at-tawbah', 10: 'yunus', 11: 'hud', 12: 'yusuf',
  13: 'ar-rad', 14: 'ibrahim', 15: 'al-hijr', 16: 'an-nahl',
  17: 'al-isra', 18: 'al-kahf', 19: 'maryam', 20: 'taha',
  21: 'al-anbya', 22: 'al-hajj', 23: 'al-muminun', 24: 'an-nur',
  25: 'al-furqan', 26: 'ash-shuara', 27: 'an-naml', 28: 'al-qasas',
  29: 'al-ankabut', 30: 'ar-rum', 31: 'luqman', 32: 'as-sajdah',
  33: 'al-ahzab', 34: 'saba', 35: 'fatir', 36: 'ya-sin',
  37: 'as-saffat', 38: 'sad', 39: 'az-zumar', 40: 'ghafir',
  41: 'fussilat', 42: 'ash-shuraa', 43: 'az-zukhruf', 44: 'ad-dukhan',
  45: 'al-jathiyah', 46: 'al-ahqaf', 47: 'muhammad', 48: 'al-fath',
  49: 'al-hujurat', 50: 'qaf', 51: 'adh-dhariyat', 52: 'at-tur',
  53: 'an-najm', 54: 'al-qamar', 55: 'ar-rahman', 56: 'al-waqiah',
  57: 'al-hadid', 58: 'al-mujadila', 59: 'al-hashr', 60: 'al-mumtahanah',
  61: 'as-saf', 62: 'al-jumuah', 63: 'al-munafiqun', 64: 'at-taghabun',
  65: 'at-talaq', 66: 'at-tahrim', 67: 'al-mulk', 68: 'al-qalam',
  69: 'al-haqqah', 70: 'al-maarij', 71: 'nuh', 72: 'al-jinn',
  73: 'al-muzzammil', 74: 'al-muddaththir', 75: 'al-qiyamah', 76: 'al-insan',
  77: 'al-mursalat', 78: 'an-naba', 79: 'an-naziat', 80: 'abasa',
  81: 'at-takwir', 82: 'al-infitar', 83: 'al-mutaffifin', 84: 'al-inshiqaq',
  85: 'al-buruj', 86: 'at-tariq', 87: 'al-ala', 88: 'al-ghashiyah',
  89: 'al-fajr', 90: 'al-balad', 91: 'ash-shams', 92: 'al-layl',
  93: 'ad-duhaa', 94: 'ash-sharh', 95: 'at-tin', 96: 'al-alaq',
  97: 'al-qadr', 98: 'al-bayyinah', 99: 'az-zalzalah', 100: 'al-adiyat',
  101: 'al-qariah', 102: 'at-takathur', 103: 'al-asr', 104: 'al-humazah',
  105: 'al-fil', 106: 'quraysh', 107: 'al-maun', 108: 'al-kawthar',
  109: 'al-kafirun', 110: 'an-nasr', 111: 'al-masad', 112: 'al-ikhlas',
  113: 'al-falaq', 114: 'an-nas',
};

// Display name (name_simple) per chapter id (1..114), verbatim from
// server/chaptersCatalog.json (the same values the API returns and the
// client renders in AyahPage titles). GSC Option C (2026-11-26) uses
// these to compute per-ayah <title>/description/canonical in the
// middleware — the titles must match the client's exactly.
const SURAH_ID_TO_NAME_SIMPLE: Record<number, string> = {
  1: "Al-Fatihah", 2: "Al-Baqarah", 3: "Ali 'Imran", 4: "An-Nisa",
  5: "Al-Ma'idah", 6: "Al-An'am", 7: "Al-A'raf", 8: "Al-Anfal",
  9: "At-Tawbah", 10: "Yunus", 11: "Hud", 12: "Yusuf",
  13: "Ar-Ra'd", 14: "Ibrahim", 15: "Al-Hijr", 16: "An-Nahl",
  17: "Al-Isra", 18: "Al-Kahf", 19: "Maryam", 20: "Taha",
  21: "Al-Anbya", 22: "Al-Hajj", 23: "Al-Mu'minun", 24: "An-Nur",
  25: "Al-Furqan", 26: "Ash-Shu'ara", 27: "An-Naml", 28: "Al-Qasas",
  29: "Al-'Ankabut", 30: "Ar-Rum", 31: "Luqman", 32: "As-Sajdah",
  33: "Al-Ahzab", 34: "Saba", 35: "Fatir", 36: "Ya-Sin",
  37: "As-Saffat", 38: "Sad", 39: "Az-Zumar", 40: "Ghafir",
  41: "Fussilat", 42: "Ash-Shuraa", 43: "Az-Zukhruf", 44: "Ad-Dukhan",
  45: "Al-Jathiyah", 46: "Al-Ahqaf", 47: "Muhammad", 48: "Al-Fath",
  49: "Al-Hujurat", 50: "Qaf", 51: "Adh-Dhariyat", 52: "At-Tur",
  53: "An-Najm", 54: "Al-Qamar", 55: "Ar-Rahman", 56: "Al-Waqi'ah",
  57: "Al-Hadid", 58: "Al-Mujadila", 59: "Al-Hashr", 60: "Al-Mumtahanah",
  61: "As-Saf", 62: "Al-Jumu'ah", 63: "Al-Munafiqun", 64: "At-Taghabun",
  65: "At-Talaq", 66: "At-Tahrim", 67: "Al-Mulk", 68: "Al-Qalam",
  69: "Al-Haqqah", 70: "Al-Ma'arij", 71: "Nuh", 72: "Al-Jinn",
  73: "Al-Muzzammil", 74: "Al-Muddaththir", 75: "Al-Qiyamah", 76: "Al-Insan",
  77: "Al-Mursalat", 78: "An-Naba", 79: "An-Nazi'at", 80: "'Abasa",
  81: "At-Takwir", 82: "Al-Infitar", 83: "Al-Mutaffifin", 84: "Al-Inshiqaq",
  85: "Al-Buruj", 86: "At-Tariq", 87: "Al-A'la", 88: "Al-Ghashiyah",
  89: "Al-Fajr", 90: "Al-Balad", 91: "Ash-Shams", 92: "Al-Layl",
  93: "Ad-Duhaa", 94: "Ash-Sharh", 95: "At-Tin", 96: "Al-'Alaq",
  97: "Al-Qadr", 98: "Al-Bayyinah", 99: "Az-Zalzalah", 100: "Al-'Adiyat",
  101: "Al-Qari'ah", 102: "At-Takathur", 103: "Al-'Asr", 104: "Al-Humazah",
  105: "Al-Fil", 106: "Quraysh", 107: "Al-Ma'un", 108: "Al-Kawthar",
  109: "Al-Kafirun", 110: "An-Nasr", 111: "Al-Masad", 112: "Al-Ikhlas",
  113: "Al-Falaq", 114: "An-Nas",
};

// Legacy short paths (L-2) and their canonical targets.
const LEGACY_REDIRECTS: Record<string, string> = {
  '/qibla': '/prayer-times',
  '/privacy': '/privacy-policy',
  '/terms': '/terms-and-conditions',
};

const GUIDE_SLUGS = new Set([
  'how-to-read-the-quran-daily', 'understanding-tajweed-rules',
  'how-to-memorize-the-quran-hifz', 'what-is-tafsir', 'the-30-juz-explained',
  'how-to-choose-a-qari-recitation-styles', 'reading-quran-in-ramadan',
  'surah-al-baqarah-themes-lessons', 'last-10-surahs-short-surahs-daily-prayer',
  'how-to-find-qibla-direction', 'prayer-times-explained-calculation-methods',
  'quran-translations-how-to-choose', 'word-by-word-translation-learn-arabic',
  'benefits-of-listening-to-quran-recitation', 'daily-quran-habit-10-minutes',
  'surah-al-fatiha-explained-verse-by-verse', 'makki-madani-surahs-explained',
  'how-to-teach-children-the-quran', 'common-mistakes-reading-quran',
]);

// All sections the client renders at /popular/:slug (src/utils/slugs.ts
// POPULAR_SECTIONS). Only two are in the sitemap; the rest are real routes too.
const POPULAR_SLUGS = new Set([
  'ayatul-kursi', 'yaseen', 'al-mulk', 'al-kahf', 'ar-rahman', 'al-waqiah',
  'al-ikhlas', 'al-falaq', 'an-nas', 'last-two-ayahs-al-baqarah',
]);

const EXACT_ROUTES = new Set([
  '/', '/quran', '/surahs', '/juz', '/listen', '/search', '/bookmarks',
  '/prayer-times', '/qibla', '/guides', '/about', '/contact', '/privacy-policy',
  '/terms-and-conditions', '/disclaimer', '/cookie-policy', '/copyright',
  '/accessibility', '/quran-text-and-translation-methodology', '/brand',
  '/privacy', '/terms',
]);

function resolveSurahId(param: string): number | null {
  if (/^\d+$/.test(param)) {
    const id = Number(param);
    return id >= 1 && id <= 114 ? id : null;
  }
  return SURAH_SLUG_TO_ID[param] ?? null;
}

function isValidAyahNumber(chapterId: number, raw: string): boolean {
  if (!/^\d+$/.test(raw)) return false;
  const n = Number(raw);
  return n >= 1 && n <= SURAH_VERSE_COUNTS[chapterId - 1];
}

function isValidRoute(path: string): boolean {
  if (EXACT_ROUTES.has(path)) return true;
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  const [first, second, third] = parts;
  if (first === 'surah' && parts.length <= 3 && second) {
    const id = resolveSurahId(second);
    if (id === null) return false;
    if (parts.length === 2) return true;
    return isValidAyahNumber(id, third);
  }
  if (first === 'ayah' && parts.length === 3 && second) {
    const id = resolveSurahId(second);
    return id !== null && isValidAyahNumber(id, third);
  }
  if (first === 'juz' && parts.length === 2) {
    return /^\d+$/.test(second) && Number(second) >= 1 && Number(second) <= 30;
  }
  if (first === 'popular' && parts.length === 2) return POPULAR_SLUGS.has(second);
  if (first === 'guides' && parts.length === 2) return GUIDE_SLUGS.has(second);
  return false;
}

function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function redirect301(target: string): Response {
  const headers = new Headers();
  headers.set('Location', target);
  headers.set('Cache-Control', 'public, max-age=86400');
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  return new Response(null, { status: 301, headers });
}

// GSC Issue 1, Option C (2026-11-26): ayah pages without a prerendered
// file serve the SPA shell, whose <title>/description/canonical are all
// generic — the canonical even points at the homepage — so Google
// receives byte-identical HTML for all 6,232 ayah URLs and collapses
// them into one duplicate cluster. Inject per-ayah metadata into the
// shell's head so the RAW HTML carries a unique title, description and
// self-canonical on every ayah URL. The values use the exact templates
// the client renders (AyahPage usePageMetadata), computed from the
// static surah catalog — no fetch, no invented content. Returns the
// shell unchanged when the path is not a valid ayah route (M-2 already
// 404s invalid ones before this is reached) or a marker is missing.
function injectAyahMetadata(shellHtml: string, path: string): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length !== 3 || parts[0] !== 'ayah') return shellHtml;
  const id = resolveSurahId(parts[1]);
  if (id === null || !/^\d+$/.test(parts[2])) return shellHtml;
  const ayahNum = Number(parts[2]);
  if (ayahNum < 1 || ayahNum > SURAH_VERSE_COUNTS[id - 1]) return shellHtml;
  const name = SURAH_ID_TO_NAME_SIMPLE[id];
  const slug = SURAH_ID_TO_CANONICAL_SLUG[id];
  const title = `Surah ${name} Ayah ${ayahNum} (${id}:${ayahNum}) – QuranNoor`;
  const description = `Read and listen to Surah ${name}, Ayah ${ayahNum} (${id}:${ayahNum}) in authentic Uthmani Arabic script with English translation on QuranNoor.com.`;
  const canonical = `https://qurannoor.com/ayah/${slug}/${ayahNum}`;
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  let out = shellHtml;
  out = out.replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`);
  out = out.replace(
    /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/,
    `<meta name="description" content="${esc(description)}" />`
  );
  out = out.replace(
    /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/,
    `<link rel="canonical" href="${esc(canonical)}" />`
  );
  out = out.replace(
    /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/,
    `<meta property="og:url" content="${esc(canonical)}" />`
  );
  out = out.replace(
    /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/,
    `<meta property="og:title" content="${esc(title)}" />`
  );
  out = out.replace(
    /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/,
    `<meta property="og:description" content="${esc(description)}" />`
  );
  out = out.replace(
    /<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/,
    `<meta name="twitter:title" content="${esc(title)}" />`
  );
  out = out.replace(
    /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/,
    `<meta name="twitter:description" content="${esc(description)}" />`
  );
  // Phase 2 (2026-12-04, audit M1): the SPA shell carries no ayah
  // JSON-LD, so crawlers that do not run JS see only the static WebSite
  // block on the 6,144 non-prerendered ayah pages. Inject the same
  // WebPage + BreadcrumbList blocks the client renders, using the same
  // element ids: usePageMetadata and Breadcrumbs reuse an existing
  // element by id and overwrite its textContent on hydration, so the
  // rendered DOM keeps exactly one copy of each block (no duplicates).
  // The Quotation's Arabic verse text is NOT injected here: the edge has
  // no verse-text source without a blocking API fetch on every ayah
  // request (latency + failure-mode risk), so the full Quotation stays
  // in the rendered DOM and in the 92 prerendered snapshots. The
  // injected WebPage carries name / description / url / isPartOf.
  if (!out.includes('qurannoor-page-jsonld') && out.includes('</head>')) {
    const safeJson = (v: unknown) =>
      JSON.stringify(v).replace(/</g, '\\u003c');
    const pageJsonLd = safeJson({
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      name: title,
      description,
      url: canonical,
      inLanguage: 'en',
      isPartOf: { '@type': 'Book', name: 'The Noble Quran' },
    });
    const breadcrumbJsonLd = safeJson({
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://qurannoor.com/' },
        { '@type': 'ListItem', position: 2, name: 'Quran', item: 'https://qurannoor.com/quran' },
        { '@type': 'ListItem', position: 3, name: `Surah ${name}`, item: `https://qurannoor.com/surah/${slug}` },
        { '@type': 'ListItem', position: 4, name: `Ayah ${ayahNum}` },
      ],
    });
    out = out.replace(
      '</head>',
      `<script id="qurannoor-page-jsonld" type="application/ld+json">${pageJsonLd}</script><script id="qurannoor-breadcrumb-jsonld" type="application/ld+json">${breadcrumbJsonLd}</script></head>`,
    );
  }
  return out;
}

function isStaticAsset(path: string): boolean {
  return (
    path.startsWith('/assets/') ||
    path.startsWith('/icons/') ||
    /\.[a-z0-9]+$/i.test(path)
  );
}

export async function onRequest(context: {
  request: Request;
  next: () => Promise<Response>;
  env: { ASSETS: { fetch: (req: Request) => Promise<Response> } };
}): Promise<Response> {
  const { request } = context;
  try {
    const url = new URL(request.url);
    const path = url.pathname;

    // Never normalise or 404 API routes or static assets.
    if (path.startsWith('/api/') || isStaticAsset(path)) {
      return withSecurityHeaders(await context.next());
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      // H-1: the raw home-prerender path is never a public URL.
      if (path === '/__home__' || path === '/__home__/') {
        return redirect301(`/${url.search}`);
      }

      // GSC 404 follow-up (2026-11-30), fixed Phase 2 (2026-12-04,
      // audit M4): legacy colon-format URLs /<n>:<m>[-<k>]
      // (quran.com-style, e.g. /29:10-11 seen in GSC) 301 to their
      // canonical pages. Same validation as the slash rule below —
      // invalid ids / ayah numbers / ranges fall through to the M-2
      // 404 below. This runs BEFORE the M-4 lowercase normalisation so
      // an encoded colon 301s straight to the canonical page in one hop
      // (previously /2%3A255 301d to /2%3a255 and then 404d: the rule
      // only matched a literal ':'). The regex therefore matches a
      // literal ':' OR a percent-encoded colon '%3a' (case-insensitive:
      // Cloudflare normalises %3A to %3a, and new URL() preserves the
      // encoding in pathname either way).
      {
        const legacy = path.match(/^\/(\d{1,3})(?::|%3a)(\d{1,3}(?:-\d{1,3})?)$/i);
        if (legacy) {
          const id = Number(legacy[1]);
          if (id >= 1 && id <= 114) {
            const slug = SURAH_ID_TO_CANONICAL_SLUG[id];
            const second = legacy[2];
            if (/^\d+$/.test(second)) {
              const ayah = Number(second);
              if (ayah >= 1 && ayah <= SURAH_VERSE_COUNTS[id - 1]) {
                return redirect301(`/ayah/${slug}/${ayah}${url.search}`);
              }
            } else {
              const [a, b] = second.split('-').map(Number);
              if (a >= 1 && b >= a && b <= SURAH_VERSE_COUNTS[id - 1]) {
                return redirect301(`/surah/${slug}${url.search}`);
              }
            }
          }
        }
      }

      // M-4: lowercase + strip trailing slash (except root), one 301.
      const normalized =
        path.length > 1 ? path.toLowerCase().replace(/\/+$/, '') : path;
      if (normalized !== path) {
        const headers = new Headers();
        headers.set('Location', `${normalized}${url.search}`);
        headers.set('Cache-Control', 'public, max-age=86400');
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
        return new Response(null, { status: 301, headers });
      }

      // L-2: legacy short paths 301 to their canonical pages.
      if (LEGACY_REDIRECTS[path]) {
        return redirect301(`${LEGACY_REDIRECTS[path]}${url.search}`);
      }

      // L-1: numeric chapter ids and non-canonical alias slugs 301 to the
      // canonical slug, preserving an ayah segment (/surah/2/255 ->
      // /surah/al-baqarah/255, /surah/baqarah -> /surah/al-baqarah).
      {
        const parts = path.split('/').filter(Boolean);
        if (parts[0] === 'surah' && parts.length >= 2 && parts.length <= 3) {
          const id = resolveSurahId(parts[1]);
          if (id !== null) {
            const canonical = SURAH_ID_TO_CANONICAL_SLUG[id];
            if (parts[1] !== canonical) {
              const target = `/surah/${canonical}${parts[2] ? `/${parts[2]}` : ''}${url.search}`;
              return redirect301(target);
            }
          }
        }
      }

      // GSC Issue 2 (2026-11-26): legacy bare-numeric URLs /<n>[/<m>[-<k>]]
      // 301 to their canonical pages (the old site used /<surah>/<ayah>).
      // Invalid ids / ayah numbers / ranges fall through to the M-2 404
      // below — the redirect never invents a target.
      {
        const legacy = path.match(/^\/(\d{1,3})(?:\/(\d{1,3}(?:-\d{1,3})?))?$/);
        if (legacy) {
          const id = Number(legacy[1]);
          if (id >= 1 && id <= 114) {
            const slug = SURAH_ID_TO_CANONICAL_SLUG[id];
            const second = legacy[2];
            if (!second) {
              return redirect301(`/surah/${slug}${url.search}`);
            }
            if (/^\d+$/.test(second)) {
              const ayah = Number(second);
              if (ayah >= 1 && ayah <= SURAH_VERSE_COUNTS[id - 1]) {
                return redirect301(`/ayah/${slug}/${ayah}${url.search}`);
              }
            } else {
              const [a, b] = second.split('-').map(Number);
              if (a >= 1 && b >= a && b <= SURAH_VERSE_COUNTS[id - 1]) {
                return redirect301(`/surah/${slug}${url.search}`);
              }
            }
          }
        }
      }

      // M-2: unmatched route / invalid slug -> true 404, SPA shell body.
      if (!isValidRoute(path)) {
        const shell = await context.next();
        const headers = new Headers(shell.headers);
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
          if (!headers.has(k)) headers.set(k, v);
        }
        headers.set('X-Robots-Tag', 'noindex');
        headers.set('Cache-Control', 'no-store');
        return new Response(shell.body, { status: 404, headers });
      }

      // L-3: /search and /bookmarks are user pages, not content — keep
      // them out of the index (client-side meta alone is not enough).
      if (path === '/search' || path === '/bookmarks') {
        const shell = await context.next();
        const headers = new Headers(shell.headers);
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
          if (!headers.has(k)) headers.set(k, v);
        }
        headers.set('X-Robots-Tag', 'noindex');
        headers.set('Cache-Control', 'no-store');
        return new Response(shell.body, {
          status: shell.status,
          statusText: shell.statusText,
          headers,
        });
      }

      // Prerendered HTML: serve public/<path>/index.html via ASSETS so the
      // canonical no-slash URL returns 200 instead of Pages' 308 to the
      // slash URL (which would loop against the M-4 301 above). No file
      // (user page) -> fall through to the SPA shell.
      // NOTE: ASSETS.fetch('<path>/index.html') itself 308s (Pages strips
      // /index.html), so fetch the directory URL '<path>/' which serves
      // the index file directly with 200.
      if (path === '/') {
        // H-1: the home prerender lives at public/__home__/index.html
        // (Vite overwrites public/index.html on every build). Same
        // directory-URL pattern as other routes; no file yet (prerender
        // not re-run) -> fall through to the SPA shell.
        const homeRes = await context.env.ASSETS.fetch(
          new Request(new URL('/__home__/', request.url), request),
        );
        if (homeRes.status === 200) {
          const headers = new Headers(homeRes.headers);
          headers.set('Cache-Control', 'public, max-age=1800, must-revalidate');
          return withSecurityHeaders(
            new Response(homeRes.body, {
              status: homeRes.status,
              statusText: homeRes.statusText,
              headers,
            }),
          );
        }
      } else {
        const assetRes = await context.env.ASSETS.fetch(
          new Request(new URL(`${path}/`, request.url), request),
        );
        if (assetRes.status === 200) {
          // GSC Option C (2026-11-26): a 200 from ASSETS does NOT prove a
          // prerendered snapshot exists — the asset store answers a missing
          // directory with the SPA shell (200) instead of 404. A real
          // snapshot always carries embedded prerender data; the shell does
          // not. For ayah pages, read the body and only serve it untouched
          // when it is a snapshot; a shell body gets per-ayah metadata
          // injected below instead of going out generic.
          if (path.startsWith('/ayah/') && request.method === 'GET') {
            const assetHtml = await assetRes.text();
            if (!assetHtml.includes('__prerender-data__')) {
              const headers = new Headers(assetRes.headers);
              for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
                if (!headers.has(k)) headers.set(k, v);
              }
              headers.delete('content-length');
              headers.delete('content-encoding');
              return new Response(injectAyahMetadata(assetHtml, path), {
                status: 200,
                headers,
              });
            }
            // Real snapshot: the body was already consumed by text(), so
            // rebuild the response from the string instead of returning
            // the drained assetRes.
            const snapHeaders = new Headers(assetRes.headers);
            snapHeaders.delete('content-length');
            snapHeaders.delete('content-encoding');
            return withSecurityHeaders(
              new Response(assetHtml, { status: 200, headers: snapHeaders }),
            );
          }
          return withSecurityHeaders(assetRes);
        }
        // GSC Issue 1, Option C: no prerendered file for this ayah page —
        // inject per-ayah metadata into the SPA shell instead of serving
        // the generic head (see injectAyahMetadata). GET only: a HEAD
        // response has no body to rewrite, so it falls through below.
        if (path.startsWith('/ayah/') && request.method === 'GET') {
          const shell = await context.next();
          const shellHtml = await shell.text();
          const headers = new Headers(shell.headers);
          for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
            if (!headers.has(k)) headers.set(k, v);
          }
          // The body is rewritten, so the shell's Content-Length /
          // Content-Encoding no longer describe it — drop them and let
          // the edge recompute.
          headers.delete('content-length');
          headers.delete('content-encoding');
          return new Response(injectAyahMetadata(shellHtml, path), {
            status: shell.status,
            statusText: shell.statusText,
            headers,
          });
        }
      }
    }

    return withSecurityHeaders(await context.next());
  } catch {
    // Middleware must never take the site down: fall through to Pages.
    return context.next();
  }
}
