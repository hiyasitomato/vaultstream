import { DEFAULT_CUSTOM_GENRES } from "./genres";
import {
  clearCachedLibraryFromDb,
  loadCachedLibraryFromDb,
  saveCachedLibraryToDb,
} from "./thumbDb";
import type {
  CustomGenreDef,
  PlaybackProgress,
  SyncedVaultUserData,
  VaultConfig,
  VideoUserMeta,
} from "./types";

const PROGRESS_KEY = "vaultstream:progress:v1";
const USER_DATA_KEY = "vaultstream:user_data:v2";
const LEGACY_USER_META_KEY = "vaultstream:user_meta:v1";
const LEGACY_CUSTOM_GENRES_KEY = "vaultstream:custom_genres:v1";
const AUTH_SESSION_KEY = "vaultstream:auth_session:v2";
const SAVED_PASSPHRASE_KEY = "vaultstream:passphrase:v1";
const VIDEO_LIST_CACHE_PREFIX = "vaultstream:video_list_cache:v1:";
const VAULT_CONFIG_CACHE_PREFIX = "vaultstream:vault_cfg:v1:";
const CLIENT_ID_OVERRIDE_KEY = "vaultstream:client_id_override";
const FOLDER_ID_OVERRIDE_KEY = "vaultstream:folder_id_override";

export function loadCachedVaultConfig(folderId: string): VaultConfig | null {
  if (typeof window === "undefined" || !folderId) return null;
  try {
    const raw = window.localStorage.getItem(`${VAULT_CONFIG_CACHE_PREFIX}${folderId}`);
    if (!raw) return null;
    return JSON.parse(raw) as VaultConfig;
  } catch {
    return null;
  }
}

export function saveCachedVaultConfig(folderId: string, cfg: VaultConfig | null): void {
  if (typeof window === "undefined" || !folderId) return;
  try {
    if (!cfg) {
      window.localStorage.removeItem(`${VAULT_CONFIG_CACHE_PREFIX}${folderId}`);
    } else {
      window.localStorage.setItem(
        `${VAULT_CONFIG_CACHE_PREFIX}${folderId}`,
        JSON.stringify(cfg)
      );
    }
  } catch {
    // Ignore storage quota
  }
}

export function clearCachedVaultConfig(folderId: string): void {
  if (typeof window === "undefined" || !folderId) return;
  try {
    window.localStorage.removeItem(`${VAULT_CONFIG_CACHE_PREFIX}${folderId}`);
  } catch {
    // Ignore
  }
}

function removeLegacyLocalStorageVideoCache(folderId?: string): void {
  if (typeof window === "undefined") return;
  try {
    if (folderId) {
      window.localStorage.removeItem(`${VIDEO_LIST_CACHE_PREFIX}${folderId}`);
      return;
    }
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(VIDEO_LIST_CACHE_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      window.localStorage.removeItem(k);
    }
  } catch {
    // Ignore
  }
}

export function loadCachedVideoList(folderId: string): unknown[] | null {
  if (typeof window === "undefined" || !folderId) return null;
  try {
    const raw = window.localStorage.getItem(`${VIDEO_LIST_CACHE_PREFIX}${folderId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function loadCachedVideoListAsync<T>(folderId: string): Promise<T[] | null> {
  if (!folderId) return null;
  const fromDb = await loadCachedLibraryFromDb<T>(folderId);
  if (fromDb && fromDb.length > 0) {
    removeLegacyLocalStorageVideoCache(folderId);
    return fromDb;
  }
  // One-time seamless migration if a legacy localStorage cache exists
  const legacy = loadCachedVideoList(folderId) as T[] | null;
  if (legacy && legacy.length > 0) {
    try {
      await saveCachedLibraryToDb(folderId, legacy);
      removeLegacyLocalStorageVideoCache(folderId);
    } catch {
      // Keep legacy cache if IndexedDB write failed
    }
    return legacy;
  }
  return null;
}

export function saveCachedVideoList(folderId: string, items: unknown[]): void {
  if (!folderId) return;
  saveCachedLibraryToDb(folderId, items)
    .then(() => removeLegacyLocalStorageVideoCache(folderId))
    .catch(() => undefined);
}

export function clearCachedVideoList(folderId: string): void {
  if (!folderId) return;
  removeLegacyLocalStorageVideoCache(folderId);
  clearCachedLibraryFromDb(folderId).catch(() => undefined);
}

export interface SavedAuthSession {
  accessToken: string;
  expiresAt: number;
}

export function loadSavedPassphrase(): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(SAVED_PASSPHRASE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function savePassphrase(passphrase: string): void {
  if (typeof window === "undefined") return;
  try {
    if (!passphrase) {
      window.localStorage.removeItem(SAVED_PASSPHRASE_KEY);
    } else {
      window.localStorage.setItem(SAVED_PASSPHRASE_KEY, passphrase);
    }
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export function clearSavedPassphrase(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(SAVED_PASSPHRASE_KEY);
  } catch {
    // Ignore
  }
}

export function loadAuthSession(): SavedAuthSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(AUTH_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedAuthSession;
    if (
      parsed.accessToken &&
      typeof parsed.expiresAt === "number" &&
      parsed.expiresAt > Date.now() + 60_000
    ) {
      return parsed;
    }
    window.localStorage.removeItem(AUTH_SESSION_KEY);
    return null;
  } catch {
    return null;
  }
}

export function saveAuthSession(accessToken: string, expiresAt: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      AUTH_SESSION_KEY,
      JSON.stringify({ accessToken, expiresAt })
    );
  } catch {
    // Ignore
  }
}

export function clearAuthSession(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(AUTH_SESSION_KEY);
  } catch {
    // Ignore
  }
}

let cachedProgressMap: Record<string, PlaybackProgress> | null = null;
let cachedUserData: SyncedVaultUserData | null = null;
let pendingProgressFlushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingUserDataFlushTimer: ReturnType<typeof setTimeout> | null = null;
let flushListenersAttached = false;

function flushPendingStorageWrites(): void {
  if (typeof window === "undefined") return;
  if (pendingProgressFlushTimer !== null) {
    clearTimeout(pendingProgressFlushTimer);
    pendingProgressFlushTimer = null;
    if (cachedProgressMap) {
      try {
        window.localStorage.setItem(PROGRESS_KEY, JSON.stringify(cachedProgressMap));
      } catch {
        // Ignore
      }
    }
  }
  if (pendingUserDataFlushTimer !== null) {
    clearTimeout(pendingUserDataFlushTimer);
    pendingUserDataFlushTimer = null;
    if (cachedUserData) {
      try {
        window.localStorage.setItem(USER_DATA_KEY, JSON.stringify(cachedUserData));
      } catch {
        // Ignore
      }
    }
  }
}

function ensureFlushListeners(): void {
  if (flushListenersAttached || typeof window === "undefined") return;
  flushListenersAttached = true;
  window.addEventListener("pagehide", flushPendingStorageWrites);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushPendingStorageWrites();
    }
  });
}

export function loadAllProgress(): Record<string, PlaybackProgress> {
  if (typeof window === "undefined") return {};
  if (cachedProgressMap) return { ...cachedProgressMap };
  try {
    const raw = window.localStorage.getItem(PROGRESS_KEY);
    if (!raw) {
      cachedProgressMap = {};
      return {};
    }
    const parsed = JSON.parse(raw);
    cachedProgressMap =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, PlaybackProgress>)
        : {};
    return { ...cachedProgressMap };
  } catch {
    return {};
  }
}

export function saveAllProgress(all: Record<string, PlaybackProgress>): void {
  cachedProgressMap = { ...all };
  if (typeof window === "undefined") return;
  if (pendingProgressFlushTimer !== null) {
    clearTimeout(pendingProgressFlushTimer);
    pendingProgressFlushTimer = null;
  }
  try {
    window.localStorage.setItem(PROGRESS_KEY, JSON.stringify(all));
  } catch {
    // Ignore
  }
}

export function mergeProgressMaps(
  localMap: Record<string, PlaybackProgress>,
  remoteMap: Record<string, PlaybackProgress> | undefined
): Record<string, PlaybackProgress> {
  if (!remoteMap) return { ...localMap };
  const merged: Record<string, PlaybackProgress> = { ...localMap };
  for (const [vid, remote] of Object.entries(remoteMap)) {
    const local = merged[vid];
    if (!local || (remote.updatedAt ?? 0) > (local.updatedAt ?? 0)) {
      merged[vid] = {
        ...remote,
        playCount: Math.max(local?.playCount ?? 0, remote.playCount ?? 0),
      };
    } else {
      merged[vid] = {
        ...local,
        playCount: Math.max(local.playCount ?? 0, remote.playCount ?? 0),
      };
    }
  }
  return merged;
}

export function saveVideoProgress(
  videoId: string,
  currentTime: number,
  duration: number,
  incrementPlayCount = false
): PlaybackProgress {
  const all = cachedProgressMap ?? loadAllProgress();
  const prev = all[videoId];
  const next: PlaybackProgress = {
    currentTime: Number.isFinite(currentTime) ? currentTime : prev?.currentTime ?? 0,
    duration: Number.isFinite(duration) && duration > 0 ? duration : prev?.duration ?? 0,
    updatedAt: Date.now(),
    playCount: (prev?.playCount ?? 0) + (incrementPlayCount ? 1 : 0),
  };
  all[videoId] = next;
  cachedProgressMap = all;
  if (typeof window !== "undefined") {
    ensureFlushListeners();
    if (pendingProgressFlushTimer !== null) {
      clearTimeout(pendingProgressFlushTimer);
    }
    pendingProgressFlushTimer = setTimeout(() => {
      pendingProgressFlushTimer = null;
      if (!cachedProgressMap) return;
      try {
        window.localStorage.setItem(PROGRESS_KEY, JSON.stringify(cachedProgressMap));
      } catch {
        // Ignore
      }
    }, 800);
  }
  return next;
}

export function createDefaultUserData(): SyncedVaultUserData {
  return {
    version: 1,
    updatedAt: 0,
    useAutoGenres: false,
    customGenres: DEFAULT_CUSTOM_GENRES.map((g) => ({ ...g })),
    videoMeta: {},
  };
}

export function loadLocalUserData(): SyncedVaultUserData {
  if (typeof window === "undefined") return createDefaultUserData();
  if (cachedUserData) return cachedUserData;
  try {
    const raw = window.localStorage.getItem(USER_DATA_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SyncedVaultUserData>;
      cachedUserData = {
        version: 1,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
        customGenresUpdatedAt:
          typeof parsed.customGenresUpdatedAt === "number"
            ? parsed.customGenresUpdatedAt
            : undefined,
        useAutoGenres: Boolean(parsed.useAutoGenres),
        customGenres: Array.isArray(parsed.customGenres) ? parsed.customGenres : [],
        videoMeta: parsed.videoMeta && typeof parsed.videoMeta === "object" ? parsed.videoMeta : {},
        progress: parsed.progress && typeof parsed.progress === "object" ? parsed.progress : undefined,
        queueIds: Array.isArray(parsed.queueIds)
          ? parsed.queueIds.filter((x): x is string => typeof x === "string")
          : undefined,
        queueIndex: typeof parsed.queueIndex === "number" ? parsed.queueIndex : undefined,
        queueUpdatedAt: typeof parsed.queueUpdatedAt === "number" ? parsed.queueUpdatedAt : undefined,
      };
      return cachedUserData;
    }

    // Migrate legacy v1 data if present
    const legacyMetaRaw = window.localStorage.getItem(LEGACY_USER_META_KEY);
    const legacyGenresRaw = window.localStorage.getItem(LEGACY_CUSTOM_GENRES_KEY);
    const videoMeta: Record<string, VideoUserMeta> = legacyMetaRaw
      ? (JSON.parse(legacyMetaRaw) as Record<string, VideoUserMeta>)
      : {};
    const customGenres: CustomGenreDef[] = legacyGenresRaw
      ? (JSON.parse(legacyGenresRaw) as string[])
          .filter((x) => typeof x === "string")
          .map((name) => ({ name, color: "rose" }))
      : [];

    return {
      version: 1,
      updatedAt: legacyMetaRaw || legacyGenresRaw ? Date.now() : 0,
      useAutoGenres: false,
      customGenres,
      videoMeta,
    };
  } catch {
    return createDefaultUserData();
  }
}

export function mergeSyncedUserData(
  local: SyncedVaultUserData,
  remote: SyncedVaultUserData
): SyncedVaultUserData {
  const localGlobalTs = local.updatedAt || 0;
  const remoteGlobalTs = remote.updatedAt || 0;
  const preferRemoteGlobal = remoteGlobalTs >= localGlobalTs;

  // 1. Per-video metadata merge (preserves local.videoMeta reference if remote adds no newer changes!)
  const localMetaMap = local.videoMeta ?? {};
  const remoteMetaMap = remote.videoMeta ?? {};
  const mergedVideoMeta: Record<string, VideoUserMeta> = {};
  const allVideoIds = new Set<string>([
    ...Object.keys(localMetaMap),
    ...Object.keys(remoteMetaMap),
  ]);
  let videoMetaChanged = false;

  for (const vid of allVideoIds) {
    const lMeta = localMetaMap[vid];
    const rMeta = remoteMetaMap[vid];
    if (lMeta && !rMeta) {
      mergedVideoMeta[vid] = lMeta;
      continue;
    }
    if (rMeta && !lMeta) {
      mergedVideoMeta[vid] = { ...rMeta };
      videoMetaChanged = true;
      continue;
    }
    if (!lMeta || !rMeta) continue;

    const lTs = lMeta.updatedAt ?? 0;
    const rTs = rMeta.updatedAt ?? 0;
    const pickLocal =
      lTs > 0 || rTs > 0 ? lTs >= rTs : !preferRemoteGlobal;
    const primary = pickLocal ? lMeta : rMeta;
    const secondary = pickLocal ? rMeta : lMeta;

    // Pick thumbnail metadata independently by thumbnailUpdatedAt so unrelated edits never clobber custom thumbnails
    let thumbSource: VideoUserMeta;
    if (lMeta.thumbnailUpdatedAt === rMeta.thumbnailUpdatedAt) {
      thumbSource = primary.thumbnailTimeSec != null ? primary : secondary;
    } else {
      const lThumbTs = lMeta.thumbnailUpdatedAt ? Date.parse(lMeta.thumbnailUpdatedAt) || 0 : 0;
      const rThumbTs = rMeta.thumbnailUpdatedAt ? Date.parse(rMeta.thumbnailUpdatedAt) || 0 : 0;
      thumbSource =
        lThumbTs > 0 || rThumbTs > 0
          ? lThumbTs >= rThumbTs
            ? lMeta
            : rMeta
          : primary.thumbnailTimeSec != null
            ? primary
            : secondary;
    }

    // Merge extraThumbnails independently by extraThumbnailsUpdatedAt (or union fallback if unset)
    const lExtraTs = lMeta.extraThumbnailsUpdatedAt ?? 0;
    const rExtraTs = rMeta.extraThumbnailsUpdatedAt ?? 0;
    let mergedExtraThumbs = lMeta.extraThumbnails;
    let mergedExtraTs = lExtraTs || rExtraTs || undefined;
    if (lExtraTs > 0 || rExtraTs > 0) {
      if (rExtraTs > lExtraTs) {
        mergedExtraThumbs = rMeta.extraThumbnails;
        mergedExtraTs = rExtraTs;
      } else {
        mergedExtraThumbs = lMeta.extraThumbnails;
        mergedExtraTs = lExtraTs;
      }
    } else if (rMeta.extraThumbnails && rMeta.extraThumbnails.length > 0 && !lMeta.extraThumbnails?.length) {
      mergedExtraThumbs = rMeta.extraThumbnails;
    }

    const mergedEntry: VideoUserMeta = {
      ...primary,
      thumbnailTimeSec: thumbSource.thumbnailTimeSec ?? secondary.thumbnailTimeSec,
      thumbnailUpdatedAt: thumbSource.thumbnailUpdatedAt ?? secondary.thumbnailUpdatedAt,
      thumbnailAutoPicked:
        thumbSource.thumbnailAutoPicked ?? secondary.thumbnailAutoPicked ?? undefined,
      extraThumbnails: mergedExtraThumbs,
      extraThumbnailsUpdatedAt: mergedExtraTs,
      updatedAt: Math.max(lTs, rTs) || undefined,
    };

    if (
      pickLocal &&
      mergedEntry.thumbnailTimeSec === lMeta.thumbnailTimeSec &&
      mergedEntry.thumbnailUpdatedAt === lMeta.thumbnailUpdatedAt &&
      mergedEntry.extraThumbnails === lMeta.extraThumbnails &&
      mergedEntry.extraThumbnailsUpdatedAt === lMeta.extraThumbnailsUpdatedAt &&
      mergedEntry.updatedAt === lMeta.updatedAt
    ) {
      mergedVideoMeta[vid] = lMeta;
    } else {
      mergedVideoMeta[vid] = mergedEntry;
      videoMetaChanged = true;
    }
  }

  const finalVideoMeta = videoMetaChanged ? mergedVideoMeta : localMetaMap;

  // 2. Custom genres merge: preserve local.customGenres reference when unchanged (prevents memo bust across all cards!)
  const lGenresTs = local.customGenresUpdatedAt ?? 0;
  const rGenresTs = remote.customGenresUpdatedAt ?? 0;
  let candidateGenres: CustomGenreDef[];
  if (lGenresTs > 0 || rGenresTs > 0) {
    candidateGenres =
      lGenresTs >= rGenresTs ? local.customGenres ?? [] : remote.customGenres ?? [];
  } else {
    const primaryGenres = preferRemoteGlobal
      ? remote.customGenres ?? []
      : local.customGenres ?? [];
    const secondaryGenres = preferRemoteGlobal
      ? local.customGenres ?? []
      : remote.customGenres ?? [];
    candidateGenres = primaryGenres.length > 0 ? primaryGenres : secondaryGenres;
  }
  const localGenresArr = local.customGenres ?? [];
  const sameAsLocalGenres =
    candidateGenres === localGenresArr ||
    (candidateGenres.length === localGenresArr.length &&
      candidateGenres.every(
        (g, idx) =>
          g.name === localGenresArr[idx]?.name && g.color === localGenresArr[idx]?.color
      ));
  const mergedCustomGenres = sameAsLocalGenres ? localGenresArr : [...candidateGenres];

  // 3. Progress merge (already per-video newest timestamp)
  const mergedProgress = mergeProgressMaps(local.progress ?? {}, remote.progress);

  // 4. Playback queue merge (newest queueUpdatedAt wins across devices)
  const lQueueTs = local.queueUpdatedAt ?? 0;
  const rQueueTs = remote.queueUpdatedAt ?? 0;
  const useLocalQueue =
    lQueueTs > 0 || rQueueTs > 0
      ? lQueueTs >= rQueueTs
      : (local.queueIds?.length ?? 0) >= (remote.queueIds?.length ?? 0);
  const mergedQueueIds = useLocalQueue
    ? local.queueIds
    : remote.queueIds
      ? [...remote.queueIds]
      : undefined;
  const mergedQueueIndex = useLocalQueue ? local.queueIndex : remote.queueIndex;
  const mergedQueueUpdatedAt = Math.max(lQueueTs, rQueueTs) || undefined;

  return {
    version: 1,
    updatedAt: Math.max(localGlobalTs, remoteGlobalTs),
    customGenresUpdatedAt: Math.max(lGenresTs, rGenresTs) || undefined,
    useAutoGenres: preferRemoteGlobal ? remote.useAutoGenres : local.useAutoGenres,
    customGenres: mergedCustomGenres,
    videoMeta: finalVideoMeta,
    progress: mergedProgress,
    queueIds: mergedQueueIds,
    queueIndex: mergedQueueIndex,
    queueUpdatedAt: mergedQueueUpdatedAt,
  };
}

export function saveLocalUserData(data: SyncedVaultUserData, immediate = false): void {
  cachedUserData = data;
  if (typeof window === "undefined") return;
  if (immediate) {
    if (pendingUserDataFlushTimer !== null) {
      clearTimeout(pendingUserDataFlushTimer);
      pendingUserDataFlushTimer = null;
    }
    try {
      window.localStorage.setItem(USER_DATA_KEY, JSON.stringify(data));
    } catch {
      // Ignore
    }
    return;
  }
  ensureFlushListeners();
  if (pendingUserDataFlushTimer !== null) {
    clearTimeout(pendingUserDataFlushTimer);
  }
  pendingUserDataFlushTimer = setTimeout(() => {
    pendingUserDataFlushTimer = null;
    if (!cachedUserData) return;
    try {
      window.localStorage.setItem(USER_DATA_KEY, JSON.stringify(cachedUserData));
    } catch {
      // Ignore
    }
  }, 600);
}

export function getSavedClientIdOverride(): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(CLIENT_ID_OVERRIDE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setSavedClientIdOverride(value: string): void {
  if (typeof window === "undefined") return;
  try {
    const trimmed = value.trim();
    if (!trimmed) {
      window.localStorage.removeItem(CLIENT_ID_OVERRIDE_KEY);
    } else {
      window.localStorage.setItem(CLIENT_ID_OVERRIDE_KEY, trimmed);
    }
  } catch {
    // Ignore storage write errors
  }
}

export function getSavedFolderIdOverride(): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(FOLDER_ID_OVERRIDE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setSavedFolderIdOverride(value: string): void {
  if (typeof window === "undefined") return;
  try {
    const trimmed = value.trim();
    if (!trimmed) {
      window.localStorage.removeItem(FOLDER_ID_OVERRIDE_KEY);
    } else {
      window.localStorage.setItem(FOLDER_ID_OVERRIDE_KEY, trimmed);
    }
  } catch {
    // Ignore storage write errors
  }
}

export interface DriveSyncStamps {
  configModifiedTime?: string | null;
  libraryIndexModifiedTime?: string | null;
  syncModifiedTime?: string | null;
}

const SYNC_STAMPS_KEY_PREFIX = "vaultstream_sync_stamps_v1:";

export function loadDriveSyncStamps(folderId: string): DriveSyncStamps {
  if (typeof window === "undefined" || !folderId) return {};
  try {
    const raw = window.localStorage.getItem(`${SYNC_STAMPS_KEY_PREFIX}${folderId}`);
    if (!raw) return {};
    return JSON.parse(raw) as DriveSyncStamps;
  } catch {
    return {};
  }
}

export function saveDriveSyncStamps(folderId: string, stamps: DriveSyncStamps): void {
  if (typeof window === "undefined" || !folderId) return;
  try {
    window.localStorage.setItem(
      `${SYNC_STAMPS_KEY_PREFIX}${folderId}`,
      JSON.stringify(stamps)
    );
  } catch {
    // Ignore storage write errors
  }
}

export function clearDriveSyncStamps(folderId: string): void {
  if (typeof window === "undefined" || !folderId) return;
  try {
    window.localStorage.removeItem(`${SYNC_STAMPS_KEY_PREFIX}${folderId}`);
  } catch {
    // Ignore
  }
}
