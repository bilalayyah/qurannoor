// Juz -> surah-range label, e.g. "Al-Fatihah 1 – Al-Baqarah 141".
//
// Built ONLY from the API's own verse_mapping data (first and last
// entries) plus the chapter names from the same metadata — no invented
// facts, no hard-coded ranges. Used for the Juz reader <title> (L1,
// remaining-issues 2026-12-05); JuzCard renders the same data as
// From/To lines. Returns null when the mapping is missing so callers
// can fall back to the bare "Juz N" title.
//
// Range values look like "1-7" (ayahs 1..7 of that surah) or a bare
// number; the start is the first segment, the end the last segment.
import type { Chapter, Juz } from '../types/quran';

export function getJuzRangeLabel(juz: Juz, chapters: Chapter[]): string | null {
  const entries = Object.entries(juz.verse_mapping || {}).sort(
    ([a], [b]) => Number(a) - Number(b)
  );
  if (entries.length === 0) return null;

  const firstEntry = entries[0];
  const lastEntry = entries[entries.length - 1];

  const getChapterName = (idStr: string): string => {
    const ch = chapters.find((c) => c.id === Number(idStr));
    return ch ? ch.name_simple : `Surah ${idStr}`;
  };

  const parseRangeStart = (range: string): string => range.split('-')[0] || '1';
  const parseRangeEnd = (range: string): string => {
    const parts = range.split('-');
    return parts[parts.length - 1] || '1';
  };

  const startSurahName = getChapterName(firstEntry[0]);
  const startAyah = parseRangeStart(firstEntry[1]);
  const endSurahName = getChapterName(lastEntry[0]);
  const endAyah = parseRangeEnd(lastEntry[1]);

  return `${startSurahName} ${startAyah} – ${endSurahName} ${endAyah}`;
}
