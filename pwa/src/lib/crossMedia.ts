import { CATEGORY_TAG_SET, extractSeriesBadge, getContentGenresOnly } from "./genres";
import type { VaultVideoItem } from "./types";

export interface CrossMediaSet {
  manga: VaultVideoItem;
  videos: VaultVideoItem[];
  score: number;
}

export interface CrossMediaIndex {
  linkedById: Record<string, VaultVideoItem[]>;
  sets: CrossMediaSet[];
}

export interface SeriesAndRelatedResult {
  seriesVideos: VaultVideoItem[];
  nextSeriesVideo: VaultVideoItem | null;
  relatedVideos: VaultVideoItem[];
}

const KATAKANA_RE = /[\u30a1-\u30f6]/;

function toHiragana(input: string): string {
  if (!KATAKANA_RE.test(input)) return input;
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0x30a1 && code <= 0x30f6) {
      out += String.fromCharCode(code - 0x60);
    } else {
      out += input[i];
    }
  }
  return out;
}

const GENERIC_BADGE_SET = new Set([
  "無修正",
  "無修整",
  "修正版",
  "完全版",
  "高画質",
  "hd",
  "fhd",
  "4k",
  "1080p",
  "720p",
  "480p",
  "ova",
  "oav",
  "アニメ",
  "漫画",
  "コミック",
  "新作",
  "限定版",
  "総集編",
  "dl版",
  "特典",
  "先行",
]);

const GENERIC_NOISE_RE =
  /(the\s*animation|\b(?:ova|oav|oad|hd|fhd)\b|vol\.?\s*\d+|第\s*[0-9一二三四五六七八九十百]+\s*[話巻部章弾幕回]|#\d+|\b\d+\s*[話巻]|\bep\.?\s*\d+|episode\s*\d+|part\.?\s*\d+|season\s*\d+|\d+期|前編|中編|後編|上巻|中巻|下巻|完結編|特別編|番外編|総集編|冒頭話|プレビュー版|限定版|完全版|無修正|無修整|修正版|特別版|ディレクターズカット|[一二三四五六七八九十]人目|\b(?:4k|1080p|720p|480p|libplacebo|anime|comic|manga)\b|アニメ|コミック|漫画|同人誌)/gi;

const SERIES_SPLIT_RE =
  /(?:the\s*animation|\b(?:ova|oav|oad)\b|vol\.?\s*\d+|第\s*[0-9一二三四五六七八九十百]+\s*[話巻部章弾幕回]|#\d+|\b\d+\s*[話巻]|\bep\.?\s*\d+|episode\s*\d+|part\.?\s*\d+|season\s*\d+|\d+期|前編|中編|後編|上巻|中巻|下巻|完結編|特別編|番外編|総集編|冒頭話|プレビュー版|限定版|[一二三四五六七八九十]人目|[\s\-・_]+(?:i{1,3}|iv|vi{0,3}|v|ix|x)\b|\s*[〜～「『─―])/i;

const JA_NATURAL_COLLATOR = new Intl.Collator("ja", {
  numeric: true,
  sensitivity: "base",
});

const ROMAN_TABLE: Record<string, number> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
  IX: 9,
  X: 10,
  XI: 11,
  XII: 12,
};

function romanToInt(raw: string): number | null {
  return ROMAN_TABLE[raw.toUpperCase().trim()] ?? null;
}

const KANJI_NUM_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  壱: 1,
  二: 2,
  弐: 2,
  三: 3,
  参: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function kanjiNumToInt(raw: string): number | null {
  if (raw in KANJI_NUM_MAP) return KANJI_NUM_MAP[raw];
  if (raw.startsWith("十") && raw.length === 2 && raw[1] in KANJI_NUM_MAP) {
    return 10 + KANJI_NUM_MAP[raw[1]];
  }
  const tenIdx = raw.indexOf("十");
  if (tenIdx === 1 && raw[0] in KANJI_NUM_MAP) {
    const tens = KANJI_NUM_MAP[raw[0]] * 10;
    if (raw.length === 2) return tens;
    if (raw.length === 3 && raw[2] in KANJI_NUM_MAP) return tens + KANJI_NUM_MAP[raw[2]];
  }
  return null;
}

export function extractSeriesBaseTitle(title: string): string {
  if (typeof title !== "string" || !title) return "";
  let s = title.normalize("NFKC").toLowerCase();
  s = s.replace(/\.(mp4|mkv|webm|mov|avi|m4v|ts|libplacebo)+$/gi, "");
  // Strip bracketed author/quality metadata
  s = s.replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】|（[^）]*）/g, " ").trim();
  // Cut at episode marker / subtitle delimiter (when at least 2 chars precede it)
  const splitMatch = SERIES_SPLIT_RE.exec(s);
  if (splitMatch && splitMatch.index >= 2) {
    s = s.slice(0, splitMatch.index);
  }
  // Strip trailing standalone digits or Roman numerals
  s = s.replace(/(?:[\s\-_・]+|\b)(?:i{1,3}|iv|vi{0,3}|v|ix|x|\d+)\s*$/gi, "");
  s = s.replace(GENERIC_NOISE_RE, " ");
  s = toHiragana(s);
  s = s.replace(/[\s\d_\-・〜～!！?？♥♡★☆♪♫.,、。:：;；/／\\~`'"＋+=＝「」『』─―]+/g, "");
  return s;
}

export function normalizeCrossMediaTitle(title: string): string {
  if (typeof title !== "string" || !title) return "";
  let s = title.normalize("NFKC").toLowerCase();
  // Strip common file extensions
  s = s.replace(/\.(mp4|mkv|webm|mov|avi|m4v|ts|libplacebo)+$/gi, "");
  // Strip bracketed author/circle/release metadata while preserving main title text
  s = s.replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】|（[^）]*）/g, " ");
  // Strip generic anime/manga release words so unrelated titles never match on boilerplate
  s = s.replace(GENERIC_NOISE_RE, " ");
  // Strip trailing Roman numerals so "作品I" and "作品II" match cleanly
  s = s.replace(/(?:[\s\-_・]+|\b)(?:i{1,3}|iv|vi{0,3}|v|ix|x)\s*$/gi, " ");
  s = toHiragana(s);
  // Strip spaces, digits, and punctuation
  s = s.replace(/[\s\d_\-・〜～!！?？♥♡★☆♪♫.,、。:：;；/／\\~`'"＋+=＝「」『』─―]+/g, "");
  return s;
}

export function extractEpisodeOrderKey(title: string): number {
  if (typeof title !== "string" || !title) return 500;
  const s = title.normalize("NFKC").replace(/\.(mp4|mkv|webm|mov|avi|m4v|ts|libplacebo)+$/gi, "");
  const clean = s.replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】|（[^）]*）/g, " ");

  if (/冒頭話|プロローグ|序章|第\s*0\s*[話巻]/.test(clean)) return 0;
  if (/総集編|特別編|番外編|外伝/.test(clean)) return 999;

  // Explicit numeric markers: 第2話, Vol.3, Ep.4, #5, 2話, 3巻, Part 2
  const explicitNum = clean.match(
    /(?:第\s*(\d+)\s*[話巻部章弾幕回]|(?:vol|ep|episode|part|ova|oav)\.?\s*(\d+)|#(\d+)|(\d+)\s*[話巻回])/i
  );
  if (explicitNum) {
    const numStr = explicitNum[1] || explicitNum[2] || explicitNum[3] || explicitNum[4];
    const parsed = Number.parseInt(numStr, 10);
    if (Number.isFinite(parsed)) return parsed;
  }

  // Kanji episode/volume markers: 第一話, 二十一話, 二人目
  const kanjiMatch = clean.match(/(?:第\s*([零〇一壱二弐三参四五六七八九十]{1,3})\s*[話巻部章弾幕回]|([一二三四五六七八九十])人目)/);
  if (kanjiMatch) {
    const val = kanjiNumToInt(kanjiMatch[1] || kanjiMatch[2]);
    if (val !== null) return val;
  }

  // 前編/中編/後編, 上巻/中巻/下巻, 完結編
  if (/前編|上巻/.test(clean)) return 1;
  if (/中編|中巻/.test(clean)) return 2;
  if (/後編|下巻/.test(clean)) return 3;
  if (/完結編/.test(clean)) return 4;

  // Roman numerals near end or before subtitle: "作品IV", "作品 III プレビュー"
  const romanMatch = clean.match(/(?:^|[\s\-_・]|[^\x00-\x7F])(XII|XI|IX|VIII|VII|VI|IV|III|II|V|I|X)(?:\s|$|[〜～「『(（プレビュー限定])/);
  if (romanMatch) {
    const val = romanToInt(romanMatch[1]);
    if (val !== null) return val;
  }

  // Trailing number at end or before subtitle: "他人になるクスリ6", "タイトル 2 ～サブ～"
  const trailingNum = clean.match(/(?:^|[\s\-_・]|[^\d\s])(\d{1,3})(?:\s*$|\s+[〜～「『─―])/);
  if (trailingNum) {
    const parsed = Number.parseInt(trailingNum[1], 10);
    if (Number.isFinite(parsed) && parsed < 1900) return parsed;
  }

  return 500;
}

export function compareSeriesOrder(a: VaultVideoItem, b: VaultVideoItem): number {
  const orderA = extractEpisodeOrderKey(a.title);
  const orderB = extractEpisodeOrderKey(b.title);
  if (orderA !== orderB) return orderA - orderB;
  return naturalTitleCompare(a.title, b.title);
}

function sortBySeriesOrder(items: VaultVideoItem[]): VaultVideoItem[] {
  if (items.length <= 1) return items.slice();
  return items
    .map((item) => ({ item, order: extractEpisodeOrderKey(item.title) }))
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : naturalTitleCompare(a.item.title, b.item.title)))
    .map((entry) => entry.item);
}

function getCleanSeriesBadge(title: string): string | null {
  const raw = extractSeriesBadge(title.normalize("NFKC"));
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower.length < 3 || GENERIC_BADGE_SET.has(lower)) return null;
  return lower;
}

interface ParsedTitleMeta {
  base: string;
  norm: string;
  badge: string | null;
}

const parsedTitleMetaCache = new Map<string, ParsedTitleMeta>();
const MAX_PARSED_TITLE_CACHE = 4000;

function getParsedTitleMeta(title: string): ParsedTitleMeta {
  const safe = typeof title === "string" ? title : "";
  const cached = parsedTitleMetaCache.get(safe);
  if (cached) return cached;
  const meta: ParsedTitleMeta = {
    base: extractSeriesBaseTitle(safe),
    norm: normalizeCrossMediaTitle(safe),
    badge: getCleanSeriesBadge(safe),
  };
  if (parsedTitleMetaCache.size >= MAX_PARSED_TITLE_CACHE) {
    parsedTitleMetaCache.clear();
  }
  parsedTitleMetaCache.set(safe, meta);
  return meta;
}

function isSameSeriesCandidate(
  active: VaultVideoItem,
  cand: VaultVideoItem,
  baseActive: string,
  normActive: string,
  badgeActive: string | null
): boolean {
  const { base: baseCand, norm: normCand, badge: badgeCand } = getParsedTitleMeta(cand.title);

  if (badgeActive && badgeCand && badgeActive === badgeCand) {
    return true;
  }
  if (baseActive.length >= 2 && baseActive === baseCand) {
    return true;
  }
  if (normActive.length >= 2 && normActive === normCand) {
    return true;
  }
  // Prefix/substring match on base titles (handles subtitle or OVA suffix variance)
  if (baseActive.length >= 4 && baseCand.length >= 4) {
    const shorter = baseActive.length <= baseCand.length ? baseActive : baseCand;
    const longer = baseActive.length <= baseCand.length ? baseCand : baseActive;
    if (longer.startsWith(shorter)) {
      return true;
    }
    if (computeCrossMediaScore(baseActive, baseCand) >= 78) {
      return true;
    }
  }
  if (normActive.length >= 4 && normCand.length >= 4) {
    if (computeCrossMediaScore(normActive, normCand) >= 82) {
      return true;
    }
  }
  return false;
}

let lcsPrevBuf = new Uint16Array(128);
let lcsCurrBuf = new Uint16Array(128);

function longestCommonSubstringLen(a: string, b: string): number {
  if (!a || !b) return 0;
  // Ensure `b` is always the shorter string for minimal DP buffer width
  if (b.length > a.length) {
    const swap = a;
    a = b;
    b = swap;
  }
  let best = 0;
  const n = a.length;
  const m = b.length;
  const needed = m + 1;
  if (lcsPrevBuf.length < needed) {
    const nextSize = Math.max(needed, lcsPrevBuf.length * 2);
    lcsPrevBuf = new Uint16Array(nextSize);
    lcsCurrBuf = new Uint16Array(nextSize);
  }
  lcsPrevBuf.fill(0, 0, needed);
  lcsCurrBuf[0] = 0;
  for (let i = 1; i <= n; i += 1) {
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j += 1) {
      if (ca === b.charCodeAt(j - 1)) {
        const val = lcsPrevBuf[j - 1] + 1;
        lcsCurrBuf[j] = val;
        if (val > best) best = val;
      } else {
        lcsCurrBuf[j] = 0;
      }
    }
    const tmp = lcsPrevBuf;
    lcsPrevBuf = lcsCurrBuf;
    lcsCurrBuf = tmp;
    lcsCurrBuf[0] = 0;
  }
  return best;
}

export function computeCrossMediaScore(normA: string, normB: string): number {
  if (!normA || !normB) return 0;
  if (normA === normB && normA.length >= 3) return 100;

  const shorter = normA.length <= normB.length ? normA : normB;
  const longer = normA.length <= normB.length ? normB : normA;
  if (shorter.length >= 4 && longer.includes(shorter)) {
    return 90;
  }

  // O(1) fast-reject: LCS must be >= 5 to return > 0, so a 5+ char match MUST contain
  // at least one of the non-overlapping 3-char slices spaced every 3 chars!
  if (shorter.length < 5) return 0;
  let hasSharedTri = false;
  for (let i = 0; i <= shorter.length - 3; i += 3) {
    if (longer.includes(shorter.slice(i, i + 3))) {
      hasSharedTri = true;
      break;
    }
  }
  if (!hasSharedTri && !longer.includes(shorter.slice(shorter.length - 3))) {
    return 0;
  }

  const lcs = longestCommonSubstringLen(shorter, longer);
  const minLen = shorter.length;
  if (lcs >= 7) {
    return 85;
  }
  if (lcs >= 5 && minLen > 0 && lcs / minLen >= 0.6) {
    return Math.round(60 + (lcs / minLen) * 25);
  }
  return 0;
}

function naturalTitleCompare(a: string, b: string): number {
  return JA_NATURAL_COLLATOR.compare(a, b);
}

export function buildCrossMediaIndex(items: VaultVideoItem[]): CrossMediaIndex {
  const mangas = items.filter((it) => it.kind === "manga");
  const videos = items.filter((it) => it.kind !== "manga");

  const linkedById: Record<string, VaultVideoItem[]> = {};
  const sets: CrossMediaSet[] = [];

  if (mangas.length === 0 || videos.length === 0) {
    return { linkedById, sets };
  }

  const normVideos = videos
    .map((v) => ({
      item: v,
      norm: normalizeCrossMediaTitle(v.title),
    }))
    .filter((nv) => nv.norm.length >= 3);

  // Build 4-gram & exact-3-char inverted index so we skip obviously unrelated O(M*V) pairs!
  const exact3Map = new Map<string, number[]>();
  const ngramMap = new Map<string, number[]>();
  for (let idx = 0; idx < normVideos.length; idx += 1) {
    const norm = normVideos[idx].norm;
    if (norm.length === 3) {
      let arr = exact3Map.get(norm);
      if (!arr) {
        arr = [];
        exact3Map.set(norm, arr);
      }
      arr.push(idx);
    } else {
      const seenNgrams = new Set<string>();
      for (let i = 0; i <= norm.length - 4; i += 1) {
        const gram = norm.slice(i, i + 4);
        if (seenNgrams.has(gram)) continue;
        seenNgrams.add(gram);
        let arr = ngramMap.get(gram);
        if (!arr) {
          arr = [];
          ngramMap.set(gram, arr);
        }
        arr.push(idx);
      }
    }
  }

  const videoMatchesMap = new Map<string, Array<{ manga: VaultVideoItem; score: number }>>();
  const candidateIndices = new Set<number>();

  for (const manga of mangas) {
    const normM = normalizeCrossMediaTitle(manga.title);
    if (normM.length < 3) continue;

    candidateIndices.clear();
    if (normM.length === 3) {
      const exactHits = exact3Map.get(normM);
      if (exactHits) {
        for (const idx of exactHits) candidateIndices.add(idx);
      }
    } else {
      for (let i = 0; i <= normM.length - 4; i += 1) {
        const hits = ngramMap.get(normM.slice(i, i + 4));
        if (hits) {
          for (const idx of hits) candidateIndices.add(idx);
        }
      }
    }

    if (candidateIndices.size === 0) continue;

    const matchedVideos: Array<{ video: VaultVideoItem; score: number }> = [];
    for (const idx of candidateIndices) {
      const nv = normVideos[idx];
      const sc = computeCrossMediaScore(normM, nv.norm);
      if (sc > 0) {
        matchedVideos.push({ video: nv.item, score: sc });
        const list = videoMatchesMap.get(nv.item.id) ?? [];
        list.push({ manga, score: sc });
        videoMatchesMap.set(nv.item.id, list);
      }
    }

    if (matchedVideos.length > 0) {
      let maxScore = 0;
      for (const m of matchedVideos) {
        if (m.score > maxScore) maxScore = m.score;
      }
      const topVideos = sortBySeriesOrder(matchedVideos.map((m) => m.video));
      linkedById[manga.id] = topVideos;
      sets.push({
        manga,
        videos: topVideos,
        score: maxScore,
      });
    }
  }

  for (const [videoId, matches] of videoMatchesMap.entries()) {
    matches.sort((a, b) => b.score - a.score || naturalTitleCompare(a.manga.title, b.manga.title));
    linkedById[videoId] = matches.map((m) => m.manga);
  }

  sets.sort((a, b) => b.score - a.score || naturalTitleCompare(a.manga.title, b.manga.title));
  return { linkedById, sets };
}

function quickStableHash(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export interface RelatedWorkRecommendation {
  item: VaultVideoItem;
  sharedCredits: string[];
}

function scoreRelatedCandidate(
  activeItem: VaultVideoItem,
  cand: VaultVideoItem,
  activeCategories: Set<string>,
  activeContentGenres: Set<string>,
  candGenres: string[]
): { score: number; sharedCredits: string[] } {
  let score = 0;
  const sharedCredits: string[] = [];

  if (candGenres.some((g) => activeCategories.has(g))) {
    score += 10;
  }

  for (const g of getContentGenresOnly(candGenres)) {
    if (!activeContentGenres.has(g)) continue;
    if (g.startsWith("作者:")) {
      score += 45;
      sharedCredits.push(g);
    } else if (g.startsWith("原作:")) {
      score += 35;
      sharedCredits.push(g);
    } else if (g.startsWith("制作:")) {
      score += 30;
      sharedCredits.push(g);
    } else {
      score += 5;
    }
  }

  const tie = (quickStableHash(`${activeItem.id}:${cand.id}`) % 1000) / 10000;
  return { score: score + tie, sharedCredits };
}

export function findSeriesAndRelatedVideos(
  activeVideo: VaultVideoItem,
  allVideos: VaultVideoItem[],
  videoGenresMap: Record<string, string[]>,
  relatedLimit = 12,
  progressMap?: Record<string, { currentTime: number; duration: number; updatedAt: number }>,
  userMetaMap?: Record<string, { favorite?: boolean }>
): SeriesAndRelatedResult {
  const videoCandidates = allVideos.filter(
    (v) => v.id !== activeVideo.id && v.kind !== "manga"
  );
  if (allVideos.length <= 1) {
    return { seriesVideos: [], nextSeriesVideo: null, relatedVideos: [] };
  }

  const baseActive = extractSeriesBaseTitle(activeVideo.title);
  const normActive = normalizeCrossMediaTitle(activeVideo.title);
  const badgeActive = getCleanSeriesBadge(activeVideo.title);

  const seriesMatches: VaultVideoItem[] = [];
  const seriesIdSet = new Set<string>();

  for (const cand of videoCandidates) {
    if (isSameSeriesCandidate(activeVideo, cand, baseActive, normActive, badgeActive)) {
      seriesMatches.push(cand);
      seriesIdSet.add(cand.id);
    }
  }

  // Sort full series including activeVideo to determine exact chronological next episode!
  const fullSeries = sortBySeriesOrder([activeVideo, ...seriesMatches]);
  const activeSeriesIdx = fullSeries.findIndex((v) => v.id === activeVideo.id);
  const nextSeriesVideo =
    activeSeriesIdx >= 0 && activeSeriesIdx + 1 < fullSeries.length
      ? fullSeries[activeSeriesIdx + 1]
      : null;

  // Order other series episodes so subsequent episodes (next ep first) appear before earlier ones
  const orderedOtherSeries =
    activeSeriesIdx >= 0
      ? [
          ...fullSeries.slice(activeSeriesIdx + 1),
          ...fullSeries.slice(0, activeSeriesIdx),
        ]
      : sortBySeriesOrder(seriesMatches);

  // YouTube Watch-Page Up-Next ranking:
  // Combines studio/brand/creator affinity, multi-tag similarity, unwatched freshness, and favorite affinity.
  const activeAllGenres = videoGenresMap[activeVideo.id] ?? [];
  const activeCategories = new Set(activeAllGenres.filter((g) => CATEGORY_TAG_SET.has(g)));
  const activeContentGenres = new Set(getContentGenresOnly(activeAllGenres));

  // Build user favorite-genre affinity profile (YouTube long-term session affinity)
  const favGenreAffinity = new Set<string>();
  if (userMetaMap) {
    for (const [vidId, meta] of Object.entries(userMetaMap)) {
      if (meta?.favorite) {
        for (const g of getContentGenresOnly(videoGenresMap[vidId] ?? [])) {
          favGenreAffinity.add(g);
        }
      }
    }
  }

  const scoredRelated = allVideos
    .filter((v) => v.id !== activeVideo.id && !seriesIdSet.has(v.id))
    .map((v) => {
      const gAll = videoGenresMap[v.id] ?? [];
      const { score: baseScore, sharedCredits } = scoreRelatedCandidate(
        activeVideo,
        v,
        activeCategories,
        activeContentGenres,
        gAll
      );
      let ytScore = baseScore;

      // Favorite-genre long-term affinity boost
      if (favGenreAffinity.size > 0) {
        let favHits = 0;
        for (const g of getContentGenresOnly(gAll)) {
          if (favGenreAffinity.has(g)) favHits += 1;
        }
        ytScore += Math.min(12, favHits * 3);
      }

      // Freshness / watch-completion adjustment (YouTube avoids already-finished items)
      const prog = progressMap?.[v.id];
      if (!prog || prog.currentTime <= 5) {
        ytScore += 8; // Unwatched discovery boost
      } else if (prog.duration > 0 && prog.currentTime / prog.duration >= 0.9) {
        ytScore -= 12; // Already completed
      }

      // Include manga in video recommendations when they share studio/brand/creator
      const allowed = v.kind !== "manga" || sharedCredits.length > 0;
      return { video: v, score: ytScore, allowed };
    })
    .filter((entry) => entry.allowed)
    .sort((a, b) => b.score - a.score)
    .slice(0, relatedLimit)
    .map((entry) => entry.video);

  return {
    seriesVideos: orderedOtherSeries,
    nextSeriesVideo,
    relatedVideos: scoredRelated,
  };
}

export function findRelatedWorks(
  activeItem: VaultVideoItem,
  allVideos: VaultVideoItem[],
  videoGenresMap: Record<string, string[]>,
  limit = 8,
  excludeIds?: Set<string>
): RelatedWorkRecommendation[] {
  const activeAllGenres = videoGenresMap[activeItem.id] ?? [];
  const activeCategories = new Set(activeAllGenres.filter((g) => CATEGORY_TAG_SET.has(g)));
  const activeContentGenres = new Set(getContentGenresOnly(activeAllGenres));

  return allVideos
    .filter((v) => v.id !== activeItem.id && !excludeIds?.has(v.id))
    .map((v) => {
      const gAll = videoGenresMap[v.id] ?? [];
      const { score, sharedCredits } = scoreRelatedCandidate(
        activeItem,
        v,
        activeCategories,
        activeContentGenres,
        gAll
      );
      return { item: v, sharedCredits, score };
    })
    .filter((entry) => entry.score >= 5)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ item, sharedCredits }) => ({ item, sharedCredits }));
}

export function findSeriesManga(
  activeManga: VaultVideoItem,
  allVideos: VaultVideoItem[]
): VaultVideoItem[] {
  const candidates = allVideos.filter(
    (v) => v.id !== activeManga.id && v.kind === "manga"
  );
  if (candidates.length === 0) return [activeManga];

  const baseActive = extractSeriesBaseTitle(activeManga.title);
  const normActive = normalizeCrossMediaTitle(activeManga.title);
  const badgeActive = getCleanSeriesBadge(activeManga.title);

  const matches: VaultVideoItem[] = [activeManga];
  for (const cand of candidates) {
    if (isSameSeriesCandidate(activeManga, cand, baseActive, normActive, badgeActive)) {
      matches.push(cand);
    }
  }

  return sortBySeriesOrder(matches);
}
