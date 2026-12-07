import {
  base64ToUint8Array,
  decryptAesGcmBytes,
  decryptAesGcmText,
  encryptAesGcmBytes,
  encryptAesGcmText,
} from "./crypto";
import {
  clearAllThumbDbCache,
  getCachedPlaylistBytes,
  getCachedThumbBytes,
  getManyCachedThumbBytes,
  putCachedPlaylistBytes,
  putCachedThumbBytes,
} from "./thumbDb";
import { prefetchSegmentUrl } from "./segmentCache";
import type {
  DriveFileEntry,
  SyncedVaultUserData,
  VaultConfig,
  VaultManifest,
  VaultVideoItem,
} from "./types";

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";

const SYNC_FILE_NAME = "user_meta.enc";
const LIBRARY_INDEX_FILE_NAME = "library_index.enc";

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface TokenClient {
  requestAccessToken: (overrideConfig?: { prompt?: string }) => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (response: TokenResponse) => void;
            error_callback?: (error: { type?: string; message?: string }) => void;
          }) => TokenClient;
          revoke: (token: string, done?: () => void) => void;
        };
      };
    };
  }
}

export function isValidClientId(clientId: string): boolean {
  const trimmed = clientId.trim();
  return (
    trimmed.length > 0 &&
    !trimmed.includes("<") &&
    !trimmed.includes(">") &&
    !trimmed.includes("ここに") &&
    trimmed.includes(".apps.googleusercontent.com")
  );
}

let gisLoadPromise: Promise<void> | null = null;

export function loadGoogleIdentityScript(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Browser environment required"));
  }
  if (window.google?.accounts?.oauth2) {
    return Promise.resolve();
  }
  if (gisLoadPromise) {
    return gisLoadPromise;
  }

  const pending = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://accounts.google.com/gsi/client"]'
    );
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener(
        "error",
        () => {
          existing.remove();
          reject(new Error("Google Identity Services の読み込みに失敗しました"));
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      reject(new Error("Google Identity Services の読み込みに失敗しました"));
    };
    document.head.appendChild(script);
  }).catch((err) => {
    if (gisLoadPromise === pending) {
      gisLoadPromise = null;
    }
    throw err;
  });

  gisLoadPromise = pending;
  return pending;
}

export async function requestGoogleAccessToken(
  clientId: string,
  prompt: "" | "consent" | "select_account" = "select_account"
): Promise<{ accessToken: string; expiresAt: number }> {
  await loadGoogleIdentityScript();

  return new Promise((resolve, reject) => {
    const oauth2 = window.google?.accounts?.oauth2;
    if (!oauth2) {
      reject(new Error("Google OAuth2 クライアントの初期化に失敗しました"));
      return;
    }

    let settled = false;
    const finishResolve = (val: { accessToken: string; expiresAt: number }) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: (response: TokenResponse) => {
        if (response.error || !response.access_token) {
          finishReject(
            new Error(
              response.error_description ||
                response.error ||
                "Google ログインがキャンセルされました"
            )
          );
          return;
        }
        const expiresInSec = response.expires_in ?? 3500;
        finishResolve({
          accessToken: response.access_token,
          expiresAt: Date.now() + expiresInSec * 1000,
        });
      },
      error_callback: (err) => {
        const msg =
          err?.type === "popup_closed"
            ? "Google ログインがキャンセルされました"
            : err?.type === "popup_failed_to_open"
              ? "ポップアップがブロックされました。ブラウザのポップアップ許可を確認してください"
              : err?.message || "Google ログインに失敗しました";
        finishReject(new Error(msg));
      },
    });

    client.requestAccessToken({ prompt });
  });
}

export function revokeGoogleAccessToken(accessToken: string): void {
  try {
    window.google?.accounts?.oauth2?.revoke(accessToken);
  } catch {
    // Ignore revoke errors
  }
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  maxAttempts = 3
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (init.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    try {
      const response = await fetch(url, init);
      if (response.status === 401) {
        throw new Error("AUTH_EXPIRED");
      }
      if (
        (response.status === 429 || response.status >= 500) &&
        attempt < maxAttempts
      ) {
        const retryAfterRaw = response.headers.get("Retry-After");
        const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : NaN;
        await response.body?.cancel().catch(() => undefined);
        const waitMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(5000, Math.round(retryAfterSec * 1000))
            : 300 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 150);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      return response;
    } catch (err) {
      if (
        (err instanceof Error && err.message === "AUTH_EXPIRED") ||
        (err instanceof DOMException && err.name === "AbortError") ||
        init.signal?.aborted
      ) {
        throw err;
      }
      lastErr = err;
      if (attempt === maxAttempts) throw err;
      const waitMs = 300 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 150);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Drive API request failed");
}

async function driveFetchJson<T>(url: string, accessToken: string): Promise<T> {
  const response = await fetchWithRetry(url, {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Drive API error (${response.status}): ${body.slice(0, 200)}`);
  }

  return (await response.json()) as T;
}

export async function driveFetchBytes(
  fileId: string,
  accessToken: string
): Promise<Uint8Array> {
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`;
  const response = await fetchWithRetry(url, {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw new Error(`ファイルの取得に失敗しました (${response.status})`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function driveFetchText(
  fileId: string,
  accessToken: string
): Promise<string> {
  const bytes = await driveFetchBytes(fileId, accessToken);
  return UTF8_DECODER.decode(bytes);
}

// Priority + LIFO concurrency limiter for thumbnail & storyboard sprite fetches
// HTTP/2 multiplexing easily handles 12 concurrent small thumbnail streams;
// LIFO on high/normal guarantees cards the user JUST swiped to jump ahead of scrolled-past cards!
let activeThumbFetches = 0;
const MAX_CONCURRENT_THUMB_FETCHES = 12;
const thumbHighWaiters: Array<() => void> = [];
const thumbNormalWaiters: Array<() => void> = [];
const thumbLowWaiters: Array<() => void> = [];

export type ThumbFetchPriority = "high" | "normal" | "low";

function acquireThumbSlot(priority: ThumbFetchPriority = "normal"): Promise<void> {
  // Let low-priority background warmers yield when high/normal fetches are waiting
  const canRunNow =
    priority === "low"
      ? activeThumbFetches < Math.max(4, MAX_CONCURRENT_THUMB_FETCHES - 4) &&
        thumbHighWaiters.length === 0 &&
        thumbNormalWaiters.length === 0
      : activeThumbFetches < MAX_CONCURRENT_THUMB_FETCHES;

  if (canRunNow) {
    activeThumbFetches += 1;
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    const grant = () => {
      activeThumbFetches += 1;
      resolve();
    };
    if (priority === "high") {
      // O(1) LIFO stack: most recently requested visible card / active video sprite goes first
      thumbHighWaiters.push(grant);
    } else if (priority === "normal") {
      // O(1) LIFO stack: newest swipe-ahead cards jump ahead of stale scrolled-past cards
      thumbNormalWaiters.push(grant);
    } else {
      thumbLowWaiters.push(grant);
    }
  });
}

function releaseThumbSlot(): void {
  activeThumbFetches = Math.max(0, activeThumbFetches - 1);
  const next =
    thumbHighWaiters.pop() ??
    thumbNormalWaiters.pop() ??
    (activeThumbFetches < Math.max(4, MAX_CONCURRENT_THUMB_FETCHES - 4)
      ? thumbLowWaiters.shift()
      : undefined);
  if (next) next();
}

function isMobileOrTouchDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return (
    /iPad|iPhone|iPod|Android|Mobile/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

const MAX_THUMB_CACHE = isMobileOrTouchDevice() ? 220 : 400;
const MAX_SPRITE_GRID_CACHE = 200;
const thumbCache = new Map<string, Promise<string>>();
const thumbResolvedUrls = new Map<string, string>();
const spriteGridCache = new Map<string, { cols: number; rows: number }>();
let thumbCacheGeneration = 0;

export const EMPTY_STRING_ARRAY: string[] = [];

export function getCachedSpriteGrid(
  spriteUrl: string
): { cols: number; rows: number } | null {
  return spriteGridCache.get(spriteUrl) ?? null;
}

export function setCachedSpriteGrid(
  spriteUrl: string,
  grid: { cols: number; rows: number }
): void {
  if (spriteGridCache.has(spriteUrl)) {
    spriteGridCache.delete(spriteUrl);
  }
  spriteGridCache.set(spriteUrl, grid);
  while (spriteGridCache.size > MAX_SPRITE_GRID_CACHE) {
    const oldestKey = spriteGridCache.keys().next().value;
    if (!oldestKey) break;
    spriteGridCache.delete(oldestKey);
  }
}

function makeThumbCacheKey(fileId: string, encrypted: boolean, modifiedTime?: string): string {
  return `${fileId}:${encrypted ? "enc" : "raw"}:${modifiedTime ?? ""}`;
}

function evictThumbCacheIfNeeded(): void {
  while (thumbCache.size > MAX_THUMB_CACHE) {
    const oldestKey = thumbCache.keys().next().value;
    if (!oldestKey) break;
    const oldestPromise = thumbCache.get(oldestKey);
    const oldestUrl = thumbResolvedUrls.get(oldestKey);
    thumbCache.delete(oldestKey);
    thumbResolvedUrls.delete(oldestKey);
    if (oldestUrl) {
      spriteGridCache.delete(oldestUrl);
      URL.revokeObjectURL(oldestUrl);
    } else if (oldestPromise) {
      oldestPromise
        .then((u) => {
          spriteGridCache.delete(u);
          URL.revokeObjectURL(u);
        })
        .catch(() => undefined);
    }
  }
}

export function getSyncCachedThumbnailUrl(
  fileId?: string | null,
  encrypted = false,
  modifiedTime?: string
): string | null {
  if (!fileId) return null;
  const exactKey = makeThumbCacheKey(fileId, encrypted, modifiedTime);
  const exact = thumbResolvedUrls.get(exactKey);
  if (exact) {
    // Refresh LRU position
    const p = thumbCache.get(exactKey);
    if (p) {
      thumbCache.delete(exactKey);
      thumbCache.set(exactKey, p);
    }
    return exact;
  }
  if (!modifiedTime) {
    return thumbResolvedUrls.get(makeThumbCacheKey(fileId, encrypted, "")) ?? null;
  }
  return null;
}

export function clearThumbnailCache(clearDisk = false): void {
  thumbCacheGeneration += 1;
  for (const promise of thumbCache.values()) {
    promise.then((url) => URL.revokeObjectURL(url)).catch(() => undefined);
  }
  thumbCache.clear();
  thumbResolvedUrls.clear();
  spriteGridCache.clear();
  if (clearDisk) {
    clearAllThumbDbCache().catch(() => undefined);
  }
}

// Dedicated high-speed LRU + IndexedDB cache for decrypted manga pages (zero-latency page turns & auto-slide!)
const MAX_MANGA_PAGE_CACHE = isMobileOrTouchDevice() ? 220 : 500;
const mangaPageCache = new Map<string, Promise<string>>();
const mangaResolvedUrls = new Map<string, string>();
const mangaDecodedSet = new Set<string>();
let mangaCacheGeneration = 0;

export function clearMangaPageCache(): void {
  mangaCacheGeneration += 1;
  for (const promise of mangaPageCache.values()) {
    promise.then((url) => URL.revokeObjectURL(url)).catch(() => undefined);
  }
  mangaPageCache.clear();
  mangaResolvedUrls.clear();
  mangaDecodedSet.clear();
}

export function hasMangaPageCached(fileId: string, encrypted = false): boolean {
  const key = `${fileId}:${encrypted ? "enc" : "raw"}`;
  return mangaDecodedSet.has(key);
}

export function getSyncCachedMangaPageUrl(
  fileId?: string | null,
  encrypted = false
): string | null {
  if (!fileId) return null;
  const key = `${fileId}:${encrypted ? "enc" : "raw"}`;
  const url = mangaResolvedUrls.get(key);
  if (url) {
    const p = mangaPageCache.get(key);
    if (p) {
      mangaPageCache.delete(key);
      mangaPageCache.set(key, p);
    }
    return url;
  }
  return null;
}

/**
 * Single-transaction batch IndexedDB read + parallel WebCrypto decryption for above-the-fold thumbnails.
 * Hydrates 36 thumbnails in ~10ms total instead of 36 separate IDB transactions (~150-300ms)!
 */
export async function batchWarmThumbnailsFromDisk(
  items: VaultVideoItem[],
  masterKey: CryptoKey | null
): Promise<number> {
  if (items.length === 0) return 0;
  const candidates: Array<{
    item: VaultVideoItem;
    fileId: string;
    encrypted: boolean;
    modifiedTime?: string;
    cacheKey: string;
  }> = [];

  for (const item of items) {
    if (!item.thumbnailFileId) continue;
    const encrypted = Boolean(item.encrypted);
    if (encrypted && !masterKey) continue;
    const cacheKey = makeThumbCacheKey(item.thumbnailFileId, encrypted, item.thumbnailModifiedTime);
    if (thumbResolvedUrls.has(cacheKey) || thumbCache.has(cacheKey)) continue;
    candidates.push({
      item,
      fileId: item.thumbnailFileId,
      encrypted,
      modifiedTime: item.thumbnailModifiedTime,
      cacheKey,
    });
  }
  if (candidates.length === 0) return 0;

  const gen = thumbCacheGeneration;
  const rawMap = await getManyCachedThumbBytes(
    candidates.map((c) => ({ fileId: c.fileId, expectedModifiedTime: c.modifiedTime }))
  );
  if (rawMap.size === 0 || gen !== thumbCacheGeneration) return 0;

  let warmed = 0;
  await Promise.all(
    candidates.map(async (c) => {
      const bytes = rawMap.get(c.fileId);
      if (!bytes) return;
      try {
        const plainBytes =
          c.encrypted && masterKey ? await decryptAesGcmBytes(bytes, masterKey) : bytes;
        if (
          gen !== thumbCacheGeneration ||
          thumbResolvedUrls.has(c.cacheKey) ||
          thumbCache.has(c.cacheKey)
        ) {
          return;
        }
        const blobUrl = URL.createObjectURL(
          new Blob([plainBytes as Uint8Array<ArrayBuffer>], { type: "image/jpeg" })
        );
        thumbResolvedUrls.set(c.cacheKey, blobUrl);
        thumbCache.set(c.cacheKey, Promise.resolve(blobUrl));
        warmed += 1;
      } catch {
        // Ignore individual corrupt record
      }
    })
  );
  evictThumbCacheIfNeeded();
  return warmed;
}

// Separate dedicated concurrency limiter for manga pages so home-screen thumbnails never block manga loading!
let activeMangaFetches = 0;
const MAX_CONCURRENT_MANGA_FETCHES = 10;
const mangaFetchHighWaiters: Array<() => void> = [];
const mangaFetchLowWaiters: Array<() => void> = [];

function acquireMangaSlot(priority: "high" | "low"): Promise<void> {
  // Reserve 2 dedicated slots for active high-priority page turns so background preload never blocks flips
  const canRunNow =
    priority === "low"
      ? activeMangaFetches < Math.max(2, MAX_CONCURRENT_MANGA_FETCHES - 2) &&
        mangaFetchHighWaiters.length === 0
      : activeMangaFetches < MAX_CONCURRENT_MANGA_FETCHES;
  if (canRunNow) {
    activeMangaFetches += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const grant = () => {
      activeMangaFetches += 1;
      resolve();
    };
    if (priority === "high") {
      mangaFetchHighWaiters.push(grant);
    } else {
      mangaFetchLowWaiters.push(grant);
    }
  });
}

function releaseMangaSlot(): void {
  activeMangaFetches = Math.max(0, activeMangaFetches - 1);
  const next =
    mangaFetchHighWaiters.pop() ??
    (activeMangaFetches < Math.max(2, MAX_CONCURRENT_MANGA_FETCHES - 2)
      ? mangaFetchLowWaiters.shift()
      : undefined);
  if (next) next();
}

export function driveFetchMangaPageUrl(
  fileId: string,
  accessToken: string,
  encrypted = false,
  masterKey: CryptoKey | null = null,
  mimeType = "image/jpeg",
  priority: "high" | "low" = "high"
): Promise<string> {
  const key = `${fileId}:${encrypted ? "enc" : "raw"}`;
  const existing = mangaPageCache.get(key);
  if (existing) {
    // Refresh LRU order
    mangaPageCache.delete(key);
    mangaPageCache.set(key, existing);
    return existing;
  }

  const gen = mangaCacheGeneration;
  let promise: Promise<string> | null = null;
  const pending = (async () => {
    // L2: Check persistent IndexedDB cache first (0ms network!)
    let bytes = await getCachedThumbBytes(fileId);

    if (!bytes) {
      await acquireMangaSlot(priority);
      try {
        bytes = await driveFetchBytes(fileId, accessToken);
      } finally {
        releaseMangaSlot();
      }
      // Save encrypted bytes to IndexedDB in background so re-opening this manga is instant!
      putCachedThumbBytes(fileId, bytes, "").catch(() => undefined);
    }

    let plainBytes: Uint8Array;
    if (encrypted) {
      if (!masterKey) {
        throw new Error("暗号化ページの復号鍵がありません");
      }
      plainBytes = await decryptAesGcmBytes(bytes, masterKey);
    } else {
      plainBytes = bytes;
    }

    const blobUrl = URL.createObjectURL(
      new Blob([plainBytes as Uint8Array<ArrayBuffer>], { type: mimeType || "image/jpeg" })
    );
    if (gen !== mangaCacheGeneration || mangaPageCache.get(key) !== promise) {
      URL.revokeObjectURL(blobUrl);
      throw new Error("Cache cleared");
    }
    mangaResolvedUrls.set(key, blobUrl);
    mangaDecodedSet.add(key);

    // Pre-decode image offscreen so flipping to this page renders in 0ms with zero jank
    if (typeof Image !== "undefined") {
      const img = new Image();
      img.src = blobUrl;
      if (typeof img.decode === "function") {
        img.decode().catch(() => undefined);
      }
    }

    return blobUrl;
  })().catch((err) => {
    if (mangaPageCache.get(key) === promise) {
      mangaPageCache.delete(key);
      mangaResolvedUrls.delete(key);
      mangaDecodedSet.delete(key);
    }
    throw err;
  });

  promise = pending;
  mangaPageCache.set(key, pending);
  while (mangaPageCache.size > MAX_MANGA_PAGE_CACHE) {
    const oldestKey = mangaPageCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = mangaPageCache.get(oldestKey);
    mangaPageCache.delete(oldestKey);
    mangaResolvedUrls.delete(oldestKey);
    mangaDecodedSet.delete(oldestKey);
    oldest?.then((u) => URL.revokeObjectURL(u)).catch(() => undefined);
  }
  return pending;
}

export function driveFetchCachedThumbnailUrl(
  fileId: string,
  accessToken: string,
  encrypted = false,
  masterKey: CryptoKey | null = null,
  modifiedTime?: string,
  priority: ThumbFetchPriority = "normal"
): Promise<string> {
  const key = makeThumbCacheKey(fileId, encrypted, modifiedTime);
  const existing = thumbCache.get(key);
  if (existing) {
    thumbCache.delete(key);
    thumbCache.set(key, existing);
    return existing;
  }

  const gen = thumbCacheGeneration;
  let promise: Promise<string> | null = null;
  const pending = (async () => {
    // L2: Fast local IndexedDB encrypted-bytes cache (zero network!)
    let bytes = await getCachedThumbBytes(fileId, modifiedTime);

    if (!bytes) {
      await acquireThumbSlot(priority);
      try {
        bytes = await driveFetchBytes(fileId, accessToken);
      } finally {
        releaseThumbSlot();
      }
      // Persist raw (encrypted) bytes to IndexedDB for instant future loads
      putCachedThumbBytes(fileId, bytes, modifiedTime ?? "").catch(() => undefined);
    }

    let plainBytes: Uint8Array;
    if (encrypted) {
      if (!masterKey) {
        throw new Error("暗号化サムネイルの復号鍵がありません");
      }
      plainBytes = await decryptAesGcmBytes(bytes, masterKey);
    } else {
      plainBytes = bytes;
    }

    const blobUrl = URL.createObjectURL(
      new Blob([plainBytes as Uint8Array<ArrayBuffer>], { type: "image/jpeg" })
    );
    if (gen !== thumbCacheGeneration || thumbCache.get(key) !== promise) {
      URL.revokeObjectURL(blobUrl);
      throw new Error("Cache cleared");
    }
    thumbResolvedUrls.set(key, blobUrl);

    // Pre-decode visible/swipe-ahead thumbs offscreen (skip for low-priority background warmers & sprites to save iPad RAM)
    if (priority !== "low" && typeof Image !== "undefined") {
      const img = new Image();
      img.src = blobUrl;
      if (typeof img.decode === "function") {
        img.decode().catch(() => undefined);
      }
    }

    return blobUrl;
  })().catch((err) => {
    if (thumbCache.get(key) === promise) {
      thumbCache.delete(key);
      thumbResolvedUrls.delete(key);
    }
    throw err;
  });

  promise = pending;
  thumbCache.set(key, pending);
  evictThumbCacheIfNeeded();
  return pending;
}

export async function updateThumbnailInDrive(
  thumbnailFileId: string,
  jpegBytes: Uint8Array,
  accessToken: string,
  encrypted: boolean,
  masterKey: CryptoKey | null,
  updatedAtIso?: string
): Promise<{ url: string; updatedAt: string }> {
  let uploadBytes: Uint8Array = jpegBytes;
  if (encrypted) {
    if (!masterKey) {
      throw new Error("暗号化鍵がありません");
    }
    uploadBytes = await encryptAesGcmBytes(jpegBytes, masterKey);
  }

  const uploadBuffer = uploadBytes.buffer.slice(
    uploadBytes.byteOffset,
    uploadBytes.byteOffset + uploadBytes.byteLength
  ) as ArrayBuffer;

  const response = await fetch(
    `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(thumbnailFileId)}?uploadType=media`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": encrypted ? "application/octet-stream" : "image/jpeg",
      },
      body: uploadBuffer,
    }
  );

  if (response.status === 401) {
    throw new Error("AUTH_EXPIRED");
  }
  if (!response.ok) {
    throw new Error(`サムネイルの保存に失敗しました (${response.status})`);
  }

  const stamp = updatedAtIso || new Date().toISOString();

  // Update both IndexedDB and in-memory cache immediately
  await putCachedThumbBytes(thumbnailFileId, uploadBytes, stamp);

  const prefix = `${thumbnailFileId}:${encrypted ? "enc" : "raw"}:`;
  for (const [k, oldPromise] of Array.from(thumbCache.entries())) {
    if (k.startsWith(prefix)) {
      oldPromise.then((oldUrl) => URL.revokeObjectURL(oldUrl)).catch(() => undefined);
      thumbCache.delete(k);
      thumbResolvedUrls.delete(k);
    }
  }

  const jpegBuffer = jpegBytes.buffer.slice(
    jpegBytes.byteOffset,
    jpegBytes.byteOffset + jpegBytes.byteLength
  ) as ArrayBuffer;
  const freshUrl = URL.createObjectURL(new Blob([jpegBuffer], { type: "image/jpeg" }));
  const stampedKey = makeThumbCacheKey(thumbnailFileId, encrypted, stamp);
  const baseKey = makeThumbCacheKey(thumbnailFileId, encrypted, "");
  thumbCache.set(stampedKey, Promise.resolve(freshUrl));
  thumbResolvedUrls.set(stampedKey, freshUrl);
  thumbCache.set(baseKey, Promise.resolve(freshUrl));
  thumbResolvedUrls.set(baseKey, freshUrl);
  return { url: freshUrl, updatedAt: stamp };
}

/**
 * Upload an additional encrypted (or plaintext) thumbnail into a video's Drive folder
 * for multi-thumbnail random rotation & scene-jump markers.
 */
export async function addExtraThumbnailInDrive(
  videoFolderId: string,
  jpegBytes: Uint8Array,
  accessToken: string,
  encrypted: boolean,
  masterKey: CryptoKey | null
): Promise<{ fileId: string; url: string; updatedAt: string }> {
  let uploadBytes: Uint8Array = jpegBytes;
  if (encrypted) {
    if (!masterKey) {
      throw new Error("暗号化鍵がありません");
    }
    uploadBytes = await encryptAesGcmBytes(jpegBytes, masterKey);
  }

  const stamp = new Date().toISOString();
  const fileName = encrypted ? `t_alt_${Date.now()}.enc` : `thumb_alt_${Date.now()}.jpg`;
  const fileId = await uploadOrUpdateBinaryFile(
    videoFolderId,
    fileName,
    uploadBytes,
    accessToken,
    null
  );

  await putCachedThumbBytes(fileId, uploadBytes, stamp);

  const jpegBuffer = jpegBytes.buffer.slice(
    jpegBytes.byteOffset,
    jpegBytes.byteOffset + jpegBytes.byteLength
  ) as ArrayBuffer;
  const freshUrl = URL.createObjectURL(new Blob([jpegBuffer], { type: "image/jpeg" }));
  const stampedKey = makeThumbCacheKey(fileId, encrypted, stamp);
  const baseKey = makeThumbCacheKey(fileId, encrypted, "");
  thumbCache.set(stampedKey, Promise.resolve(freshUrl));
  thumbResolvedUrls.set(stampedKey, freshUrl);
  thumbCache.set(baseKey, Promise.resolve(freshUrl));
  thumbResolvedUrls.set(baseKey, freshUrl);
  return { fileId, url: freshUrl, updatedAt: stamp };
}

export async function deleteExtraThumbnailInDrive(
  fileId: string,
  accessToken: string
): Promise<void> {
  if (!fileId) return;
  await trashDriveEntry(fileId, accessToken).catch(() => undefined);
  const prefix = `${fileId}:`;
  for (const [k, oldPromise] of Array.from(thumbCache.entries())) {
    if (k.startsWith(prefix)) {
      oldPromise.then((oldUrl) => URL.revokeObjectURL(oldUrl)).catch(() => undefined);
      thumbCache.delete(k);
      thumbResolvedUrls.delete(k);
    }
  }
}

/**
 * Upload or replace a video's storyboard sprite sheet (s.enc / sprite.jpg) in Drive
 * and immediately refresh both IndexedDB & in-memory blob caches.
 */
export async function updateSpriteInDrive(
  videoFolderId: string,
  existingSpriteFileId: string | undefined,
  jpegBytes: Uint8Array,
  accessToken: string,
  encrypted: boolean,
  masterKey: CryptoKey | null
): Promise<{ fileId: string; url: string }> {
  let uploadBytes: Uint8Array = jpegBytes;
  if (encrypted) {
    if (!masterKey) {
      throw new Error("暗号化鍵がありません");
    }
    uploadBytes = await encryptAesGcmBytes(jpegBytes, masterKey);
  }

  const fileName = encrypted ? "s.enc" : "sprite.jpg";
  const fileId = await uploadOrUpdateBinaryFile(
    videoFolderId,
    fileName,
    uploadBytes,
    accessToken,
    existingSpriteFileId ?? null
  );

  await putCachedThumbBytes(fileId, uploadBytes, "");

  const prefix = `${fileId}:`;
  for (const [k, oldPromise] of Array.from(thumbCache.entries())) {
    if (k.startsWith(prefix)) {
      oldPromise
        .then((oldUrl) => {
          spriteGridCache.delete(oldUrl);
          URL.revokeObjectURL(oldUrl);
        })
        .catch(() => undefined);
      thumbCache.delete(k);
      thumbResolvedUrls.delete(k);
    }
  }

  const jpegBuffer = jpegBytes.buffer.slice(
    jpegBytes.byteOffset,
    jpegBytes.byteOffset + jpegBytes.byteLength
  ) as ArrayBuffer;
  const freshUrl = URL.createObjectURL(new Blob([jpegBuffer], { type: "image/jpeg" }));
  const baseKey = makeThumbCacheKey(fileId, encrypted, "");
  thumbCache.set(baseKey, Promise.resolve(freshUrl));
  thumbResolvedUrls.set(baseKey, freshUrl);
  return { fileId, url: freshUrl };
}

export async function driveFetchBlobUrl(
  fileId: string,
  accessToken: string,
  encrypted = false,
  masterKey: CryptoKey | null = null,
  mimeType = "video/mp4"
): Promise<string> {
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`;
  const response = await fetch(url, {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (response.status === 401) {
    throw new Error("AUTH_EXPIRED");
  }
  if (!response.ok) {
    throw new Error(`メディアの取得に失敗しました (${response.status})`);
  }

  if (encrypted) {
    if (!masterKey) {
      throw new Error("暗号化動画の復号鍵がありません");
    }
    const encBytes = new Uint8Array(await response.arrayBuffer());
    const plainBytes = await decryptAesGcmBytes(encBytes, masterKey);
    return URL.createObjectURL(
      new Blob([plainBytes as Uint8Array<ArrayBuffer>], { type: mimeType || "video/mp4" })
    );
  }

  const blob = await response.blob();
  return URL.createObjectURL(blob);
}

export async function createDriveFolder(
  name: string,
  parentId: string,
  accessToken: string
): Promise<string> {
  const response = await fetch(`${DRIVE_API_BASE}/files?fields=id`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json; charset=UTF-8",
    },
    body: JSON.stringify({
      name,
      mimeType: "application/vnd.google-apps.folder",
      parents: [parentId],
    }),
  });
  if (response.status === 401) throw new Error("AUTH_EXPIRED");
  if (!response.ok) {
    throw new Error(`Drive フォルダ作成に失敗しました (${response.status})`);
  }
  const data = (await response.json()) as { id: string };
  return data.id;
}

/**
 * Finds an existing VaultStream root folder (by name or containing vault.json/library_index.enc)
 * or automatically creates a fresh private "VaultStream-Vault" folder in Google Drive root.
 */
export async function findOrCreateRootVaultFolder(
  accessToken: string,
  preferredName = "VaultStream-Vault"
): Promise<{ id: string; name: string; created: boolean }> {
  const folderQuery = encodeURIComponent(
    "mimeType = 'application/vnd.google-apps.folder' and trashed = false and (name = 'VaultStream-Vault' or name = 'VaultStream')"
  );
  const folderJson = await driveFetchJson<{
    files?: Array<{ id: string; name: string; parents?: string[] }>;
  }>(
    `${DRIVE_API_BASE}/files?q=${folderQuery}&orderBy=modifiedTime+desc&pageSize=10&fields=files(id,name,parents)`,
    accessToken
  );
  const found = folderJson.files ?? [];
  if (found.length > 0) {
    const preferred =
      found.find((f) => f.name === preferredName) ?? found[0];
    return { id: preferred.id, name: preferred.name, created: false };
  }

  const markerQuery = encodeURIComponent(
    "(name = 'vault.json' or name = 'library_index.enc') and trashed = false"
  );
  const markerJson = await driveFetchJson<{
    files?: Array<{ id: string; parents?: string[] }>;
  }>(
    `${DRIVE_API_BASE}/files?q=${markerQuery}&orderBy=modifiedTime+desc&pageSize=10&fields=files(id,parents)`,
    accessToken
  );
  for (const file of markerJson.files ?? []) {
    const parentId = file.parents?.[0];
    if (!parentId) continue;
    const metaRes = await fetchWithRetry(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(parentId)}?fields=id,name,trashed`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (metaRes.ok) {
      const meta = (await metaRes.json()) as {
        id: string;
        name?: string;
        trashed?: boolean;
      };
      if (!meta.trashed) {
        return {
          id: meta.id,
          name: meta.name || preferredName,
          created: false,
        };
      }
    }
  }

  const createRes = await fetch(`${DRIVE_API_BASE}/files?fields=id,name`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json; charset=UTF-8",
    },
    body: JSON.stringify({
      name: preferredName,
      mimeType: "application/vnd.google-apps.folder",
    }),
  });
  if (createRes.status === 401) throw new Error("AUTH_EXPIRED");
  if (!createRes.ok) {
    throw new Error(`Vault フォルダの自動作成に失敗しました (${createRes.status})`);
  }
  const created = (await createRes.json()) as { id: string; name?: string };
  return {
    id: created.id,
    name: created.name || preferredName,
    created: true,
  };
}

export async function saveVaultConfigToDrive(
  rootFolderId: string,
  config: VaultConfig,
  accessToken: string,
  existingConfigFileId?: string | null
): Promise<string> {
  let targetFileId = existingConfigFileId ?? null;
  if (!targetFileId) {
    try {
      const query = `'${rootFolderId.replace(/'/g, "\\'")}' in parents and name = 'vault.json' and trashed = false`;
      const data = await driveFetchJson<{ files?: Array<{ id: string }> }>(
        `${DRIVE_API_BASE}/files?q=${encodeURIComponent(query)}&pageSize=1&fields=files(id)`,
        accessToken
      );
      targetFileId = data.files?.[0]?.id ?? null;
    } catch (err) {
      if (err instanceof Error && err.message === "AUTH_EXPIRED") throw err;
    }
  }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(config, null, 2));
  return uploadOrUpdateBinaryFile(
    rootFolderId,
    "vault.json",
    jsonBytes,
    accessToken,
    targetFileId
  );
}

export async function uploadFileResumableToDrive(
  parentId: string,
  fileName: string,
  payloadBytes: Uint8Array,
  mimeType: string,
  accessToken: string,
  onProgress?: (percent: number) => void
): Promise<string> {
  // Initiate Google Drive resumable upload session
  const initRes = await fetch(`${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&fields=id`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": mimeType,
      "X-Upload-Content-Length": String(payloadBytes.byteLength),
    },
    body: JSON.stringify({
      name: fileName,
      parents: [parentId],
    }),
  });

  if (initRes.status === 401) throw new Error("AUTH_EXPIRED");
  if (!initRes.ok) {
    throw new Error(`アップロード初期化に失敗しました (${initRes.status})`);
  }

  const uploadUrl = initRes.headers.get("Location");
  if (!uploadUrl) {
    throw new Error("アップロード先 URL の取得に失敗しました");
  }

  const blobPart =
    payloadBytes.byteOffset === 0 &&
    payloadBytes.byteLength === payloadBytes.buffer.byteLength
      ? (payloadBytes.buffer as ArrayBuffer)
      : (payloadBytes.buffer.slice(
          payloadBytes.byteOffset,
          payloadBytes.byteOffset + payloadBytes.byteLength
        ) as ArrayBuffer);

  return new Promise<string>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl, true);
    xhr.setRequestHeader("Content-Type", mimeType);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };

    xhr.onload = () => {
      if (xhr.status === 401) {
        reject(new Error("AUTH_EXPIRED"));
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed = JSON.parse(xhr.responseText) as { id?: string };
          if (parsed.id) {
            onProgress?.(100);
            resolve(parsed.id);
            return;
          }
        } catch {
          // Fallthrough
        }
        reject(new Error("アップロード結果の解析に失敗しました"));
      } else {
        reject(new Error(`アップロードに失敗しました (${xhr.status})`));
      }
    };

    xhr.onerror = () => reject(new Error("ネットワークエラーによりアップロードが中断されました"));
    xhr.onabort = () => reject(new Error("アップロードが中断されました"));
    xhr.ontimeout = () => reject(new Error("アップロードがタイムアウトしました"));
    xhr.send(new Blob([blobPart], { type: mimeType }));
  });
}

const MULTIPART_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Fast single-round-trip multipart upload for files <= 5MB (with automatic
 * retry on 429/5xx), falling back to resumable upload for larger payloads.
 */
export async function uploadFileFastToDrive(
  parentId: string,
  fileName: string,
  payloadBytes: Uint8Array,
  mimeType: string,
  accessToken: string,
  maxAttempts = 4
): Promise<string> {
  if (payloadBytes.byteLength > MULTIPART_MAX_BYTES) {
    return uploadFileResumableToDrive(
      parentId,
      fileName,
      payloadBytes,
      mimeType,
      accessToken
    );
  }

  const blobPart =
    payloadBytes.byteOffset === 0 &&
    payloadBytes.byteLength === payloadBytes.buffer.byteLength
      ? (payloadBytes.buffer as ArrayBuffer)
      : (payloadBytes.buffer.slice(
          payloadBytes.byteOffset,
          payloadBytes.byteOffset + payloadBytes.byteLength
        ) as ArrayBuffer);

  const enc = new TextEncoder();
  const metadataPart = JSON.stringify({
    name: fileName,
    parents: [parentId],
    mimeType,
  });

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const boundary = `vs_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
      const preamble = enc.encode(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataPart}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`
      );
      const epilogue = enc.encode(`\r\n--${boundary}--`);
      const bodyBlob = new Blob([preamble, blobPart, epilogue]);

      const response = await fetch(
        `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": `multipart/related; boundary=${boundary}`,
          },
          body: bodyBlob,
        }
      );

      if (response.status === 401) throw new Error("AUTH_EXPIRED");
      if (response.ok) {
        const parsed = (await response.json()) as { id?: string };
        if (parsed.id) return parsed.id;
        throw new Error("アップロード結果の解析に失敗しました");
      }

      const retryable = response.status === 429 || response.status === 403 || response.status >= 500;
      if (!retryable || attempt === maxAttempts) {
        const fatal = new Error(`アップロードに失敗しました (${response.status})`);
        (fatal as Error & { nonRetryable?: boolean }).nonRetryable = !retryable;
        throw fatal;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (err) {
      if (err instanceof Error && (err.message === "AUTH_EXPIRED" || (err as Error & { nonRetryable?: boolean }).nonRetryable)) {
        throw err;
      }
      lastError = err;
      if (attempt === maxAttempts) throw err;
    }

    const waitMs = 450 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("アップロードに失敗しました");
}

async function listFolderChildren(
  folderId: string,
  accessToken: string
): Promise<DriveFileEntry[]> {
  const entries: DriveFileEntry[] = [];
  let pageToken: string | undefined;

  do {
    const query = `'${folderId.replace(/'/g, "\\'")}' in parents and trashed = false`;
    const params = new URLSearchParams({
      q: query,
      fields: "nextPageToken, files(id, name, mimeType, size, createdTime, modifiedTime)",
      pageSize: "1000",
      orderBy: "createdTime desc",
    });
    if (pageToken) {
      params.set("pageToken", pageToken);
    }

    const data = await driveFetchJson<{
      files?: DriveFileEntry[];
      nextPageToken?: string;
    }>(`${DRIVE_API_BASE}/files?${params.toString()}`, accessToken);

    if (data.files) {
      for (const f of data.files) entries.push(f);
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  return entries;
}

async function uploadOrUpdateBinaryFile(
  rootFolderId: string,
  fileName: string,
  payloadBytes: Uint8Array,
  accessToken: string,
  existingFileId: string | null
): Promise<string> {
  const payloadView = payloadBytes as Uint8Array<ArrayBuffer>;

  if (existingFileId) {
    const response = await fetchWithRetry(
      `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingFileId)}?uploadType=media`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/octet-stream",
        },
        body: payloadView,
      }
    );
    if (!response.ok) {
      throw new Error(`同期保存に失敗しました (${response.status})`);
    }
    return existingFileId;
  }

  const boundary = "vaultstream_boundary_" + Date.now();
  const metadataPart = JSON.stringify({
    name: fileName,
    parents: [rootFolderId],
    mimeType: "application/octet-stream",
  });

  const preamble = UTF8_ENCODER.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataPart}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const epilogue = UTF8_ENCODER.encode(`\r\n--${boundary}--`);
  const bodyBlob = new Blob([preamble, payloadView, epilogue]);

  const response = await fetchWithRetry(`${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": `multipart/related; boundary=${boundary}`,
    },
    body: bodyBlob,
  });
  if (!response.ok) {
    throw new Error(`同期ファイルの作成に失敗しました (${response.status})`);
  }
  const created = (await response.json()) as { id: string };
  return created.id;
}

export interface RootFolderSnapshot {
  entries: DriveFileEntry[];
  vaultConfig: VaultConfig | null;
  configModifiedTime: string | null;
  syncFileId: string | null;
  syncModifiedTime: string | null;
  libraryIndexFileId: string | null;
  libraryIndexModifiedTime: string | null;
}

export async function inspectVaultRoot(
  rootFolderId: string,
  accessToken: string,
  cachedConfigHint?: { config: VaultConfig | null; modifiedTime?: string | null }
): Promise<RootFolderSnapshot> {
  const entries = await listFolderChildren(rootFolderId, accessToken);
  const configFile = entries.find((f) => f.name === "vault.json");
  const syncFile = entries.find((f) => f.name === SYNC_FILE_NAME);
  const indexFile = entries.find((f) => f.name === LIBRARY_INDEX_FILE_NAME);

  let vaultConfig: VaultConfig | null = null;
  if (configFile) {
    if (
      cachedConfigHint?.config &&
      cachedConfigHint.modifiedTime &&
      configFile.modifiedTime &&
      cachedConfigHint.modifiedTime === configFile.modifiedTime
    ) {
      // Unchanged vault.json -> skip extra Google Drive roundtrip!
      vaultConfig = cachedConfigHint.config;
    } else {
      const raw = await driveFetchText(configFile.id, accessToken);
      vaultConfig = JSON.parse(raw) as VaultConfig;
    }
  }

  return {
    entries,
    vaultConfig,
    configModifiedTime: configFile?.modifiedTime ?? null,
    syncFileId: syncFile?.id ?? null,
    syncModifiedTime: syncFile?.modifiedTime ?? null,
    libraryIndexFileId: indexFile?.id ?? null,
    libraryIndexModifiedTime: indexFile?.modifiedTime ?? null,
  };
}

export async function loadSyncedUserDataFromDrive(
  syncFileId: string | null,
  accessToken: string,
  masterKey: CryptoKey | null
): Promise<SyncedVaultUserData | null> {
  if (!syncFileId) return null;
  try {
    const rawBytes = await driveFetchBytes(syncFileId, accessToken);
    const jsonText = masterKey
      ? await decryptAesGcmText(rawBytes, masterKey)
      : new TextDecoder("utf-8").decode(rawBytes);
    return JSON.parse(jsonText) as SyncedVaultUserData;
  } catch (err) {
    if (err instanceof Error && err.message === "AUTH_EXPIRED") {
      throw err;
    }
    return null;
  }
}

export interface DriveRevisionInfo {
  id: string;
  modifiedTime?: string;
  size?: string;
}

export async function listUserMetaRevisions(
  syncFileId: string | null,
  accessToken: string
): Promise<DriveRevisionInfo[]> {
  if (!syncFileId) return [];
  const all: DriveRevisionInfo[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({
      fields: "nextPageToken,revisions(id,modifiedTime,size)",
      pageSize: "200",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const data = await driveFetchJson<{
      revisions?: DriveRevisionInfo[];
      nextPageToken?: string;
    }>(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(syncFileId)}/revisions?${params.toString()}`,
      accessToken
    );
    if (data.revisions) {
      for (const rev of data.revisions) all.push(rev);
    }
    pageToken = data.nextPageToken;
  } while (pageToken);
  return all;
}

export async function loadUserMetaRevisionFromDrive(
  syncFileId: string,
  revisionId: string,
  accessToken: string,
  masterKey: CryptoKey | null
): Promise<SyncedVaultUserData | null> {
  try {
    const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(syncFileId)}/revisions/${encodeURIComponent(revisionId)}?alt=media`;
    const response = await fetch(url, {
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    if (response.status === 401) {
      throw new Error("AUTH_EXPIRED");
    }
    if (!response.ok) return null;
    const rawBytes = new Uint8Array(await response.arrayBuffer());
    const jsonText = masterKey
      ? await decryptAesGcmText(rawBytes, masterKey)
      : new TextDecoder("utf-8").decode(rawBytes);
    return JSON.parse(jsonText) as SyncedVaultUserData;
  } catch (err) {
    if (err instanceof Error && err.message === "AUTH_EXPIRED") {
      throw err;
    }
    return null;
  }
}

export async function saveSyncedUserDataToDrive(
  rootFolderId: string,
  accessToken: string,
  masterKey: CryptoKey | null,
  data: SyncedVaultUserData,
  existingFileId: string | null
): Promise<string> {
  const jsonText = JSON.stringify(data);
  const payloadBytes = masterKey
    ? await encryptAesGcmText(jsonText, masterKey)
    : new TextEncoder().encode(jsonText);
  return uploadOrUpdateBinaryFile(
    rootFolderId,
    SYNC_FILE_NAME,
    payloadBytes,
    accessToken,
    existingFileId
  );
}

interface EncryptedLibraryIndex {
  version: number;
  updatedAt: number;
  items: VaultVideoItem[];
}

async function readLibraryIndex(
  indexFileId: string,
  accessToken: string,
  masterKey: CryptoKey | null
): Promise<VaultVideoItem[] | null> {
  try {
    const rawBytes = await driveFetchBytes(indexFileId, accessToken);
    const jsonText = masterKey
      ? await decryptAesGcmText(rawBytes, masterKey)
      : new TextDecoder("utf-8").decode(rawBytes);
    const parsed = JSON.parse(jsonText) as EncryptedLibraryIndex;
    return Array.isArray(parsed.items) ? parsed.items : null;
  } catch (err) {
    if (err instanceof Error && err.message === "AUTH_EXPIRED") {
      throw err;
    }
    return null;
  }
}

async function writeLibraryIndex(
  rootFolderId: string,
  items: VaultVideoItem[],
  accessToken: string,
  masterKey: CryptoKey | null,
  existingIndexFileId: string | null
): Promise<void> {
  try {
    const payload: EncryptedLibraryIndex = {
      version: 1,
      updatedAt: Date.now(),
      items,
    };
    const jsonText = JSON.stringify(payload);
    const bytes = masterKey
      ? await encryptAesGcmText(jsonText, masterKey)
      : new TextEncoder().encode(jsonText);
    await uploadOrUpdateBinaryFile(
      rootFolderId,
      LIBRARY_INDEX_FILE_NAME,
      bytes,
      accessToken,
      existingIndexFileId
    );
  } catch {
    // Index caching is a best-effort speed optimization; ignore write failures
  }
}

async function trashDriveEntry(id: string, accessToken: string): Promise<void> {
  const response = await fetchWithRetry(
    `${DRIVE_API_BASE}/files/${encodeURIComponent(id)}?supportsAllDrives=true`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ trashed: true }),
    }
  );
  if (!response.ok && response.status !== 404) {
    const body = await response.text().catch(() => "");
    throw new Error(`削除に失敗しました (${response.status}): ${body.slice(0, 200)}`);
  }
}

export async function trashVaultItemsInDrive(
  rootFolderId: string,
  items: VaultVideoItem[],
  accessToken: string,
  masterKey: CryptoKey | null
): Promise<void> {
  if (items.length === 0) return;

  const trashedTargets = new Set<string>();
  const targetQueue: string[] = [];
  const deletedIds = new Set<string>();
  const deletedFolderIds = new Set<string>();

  const enqueueTarget = (id?: string) => {
    if (!id || trashedTargets.has(id)) return;
    trashedTargets.add(id);
    targetQueue.push(id);
  };

  for (const item of items) {
    deletedIds.add(item.id);
    if (item.folderId && item.folderId !== rootFolderId) {
      deletedFolderIds.add(item.folderId);
      enqueueTarget(item.folderId);
    } else {
      enqueueTarget(item.directFileId);
      enqueueTarget(item.thumbnailFileId);
    }
  }

  let cursor = 0;
  const workerCount = Math.min(6, targetQueue.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < targetQueue.length) {
        const id = targetQueue[cursor++];
        await trashDriveEntry(id, accessToken);
      }
    })
  );

  try {
    const idxQuery = `'${rootFolderId.replace(/'/g, "\\'")}' in parents and name = '${LIBRARY_INDEX_FILE_NAME}' and trashed = false`;
    const idxParams = new URLSearchParams({
      q: idxQuery,
      fields: "files(id)",
      pageSize: "1",
    });
    const idxData = await driveFetchJson<{ files?: Array<{ id: string }> }>(
      `${DRIVE_API_BASE}/files?${idxParams.toString()}`,
      accessToken
    );
    const indexEntry = idxData.files?.[0] ?? null;
    if (indexEntry) {
      const existingItems = await readLibraryIndex(indexEntry.id, accessToken, masterKey);
      if (existingItems) {
        const filtered = existingItems.filter(
          (entry) => !deletedIds.has(entry.id) && !deletedFolderIds.has(entry.folderId)
        );
        if (filtered.length !== existingItems.length) {
          await writeLibraryIndex(rootFolderId, filtered, accessToken, masterKey, indexEntry.id);
        }
      }
    }
  } catch {
    // Best-effort index cleanup
  }
}

export async function fetchVaultVideosFast(
  rootFolderId: string,
  rootSnapshot: RootFolderSnapshot,
  accessToken: string,
  masterKey: CryptoKey | null = null,
  forceFullScan = false
): Promise<VaultVideoItem[]> {
  const folders = rootSnapshot.entries.filter(
    (entry) => entry.mimeType === "application/vnd.google-apps.folder"
  );
  const directVideos = rootSnapshot.entries.filter((entry) =>
    entry.mimeType.startsWith("video/")
  );

  // Step 1: Load single-file encrypted library index if available (saves ~80+ API calls!)
  const indexedByFolderId = new Map<string, VaultVideoItem>();
  if (!forceFullScan && rootSnapshot.libraryIndexFileId) {
    const indexedItems = await readLibraryIndex(
      rootSnapshot.libraryIndexFileId,
      accessToken,
      masterKey
    );
    if (indexedItems) {
      for (const item of indexedItems) {
        if (
          item.folderId &&
          (item.kind === "hls" || item.kind === "manga" || item.manifest?.directFileId)
        ) {
          indexedByFolderId.set(item.folderId, item);
        }
      }
    }
  }

  // Step 2: Only fetch folders that are NOT yet in the encrypted index!
  const missingFolders = folders.filter((f) => !indexedByFolderId.has(f.id));
  const fetchedNewItems: VaultVideoItem[] = [];
  let scanFailures = 0;

  const CONCURRENCY = 10;
  for (let i = 0; i < missingFolders.length; i += CONCURRENCY) {
    const batch = missingFolders.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (folder): Promise<VaultVideoItem | null> => {
        try {
          const files = await listFolderChildren(folder.id, accessToken);
          const encManifestFile = files.find((f) => f.name === "m.enc");
          const plainManifestFile = files.find((f) => f.name === "manifest.json");

          let manifest: VaultManifest | null = null;
          let isEncrypted = false;

          if (encManifestFile && masterKey) {
            const rawBytes = await driveFetchBytes(encManifestFile.id, accessToken);
            const jsonText = await decryptAesGcmText(rawBytes, masterKey);
            manifest = JSON.parse(jsonText) as VaultManifest;
            isEncrypted = true;
          } else if (plainManifestFile) {
            const raw = await driveFetchText(plainManifestFile.id, accessToken);
            manifest = JSON.parse(raw) as VaultManifest;
            isEncrypted = Boolean(manifest.encrypted);
          } else {
            return null;
          }

          const isManga =
            manifest?.kind === "manga" ||
            (Array.isArray(manifest?.pages) && manifest.pages.length > 0);

          if (!isManga && !manifest?.playlistFileId && !manifest?.directFileId) {
            return null;
          }

          if (isManga) {
            const thumbEntry = files.find((f) =>
              isEncrypted
                ? f.name === "t.enc"
                : f.name === "thumbnail.jpg" || f.name === "thumb.jpg"
            );
            const pages = manifest.pages ?? [];
            const thumbFileId =
              manifest.thumbnailFileId || thumbEntry?.id || pages[0]?.fileId;
            return {
              id: manifest.id || folder.id,
              folderId: folder.id,
              title: manifest.title || folder.name,
              createdAt:
                manifest.createdAt || folder.createdTime || new Date().toISOString(),
              duration: 0,
              sizeBytes: manifest.sizeBytes,
              kind: "manga",
              encrypted: isEncrypted,
              manifest: {
                ...manifest,
                kind: "manga",
                encrypted: isEncrypted,
                thumbnailFileId: thumbFileId,
                pageCount: manifest.pageCount ?? pages.length,
                pages,
              },
              thumbnailFileId: thumbFileId,
              thumbnailModifiedTime: thumbEntry?.modifiedTime,
              pageCount: manifest.pageCount ?? pages.length,
              sourceFileName: manifest.sourceFileName || folder.name,
            };
          }

          const isDirectPackaged = !manifest.playlistFileId && Boolean(manifest.directFileId);

          const segments: Record<string, string> = { ...(manifest.segments ?? {}) };
          if (!isDirectPackaged) {
            for (const f of files) {
              if (
                (f.name.endsWith(".ts") ||
                  f.name.endsWith(".m4s") ||
                  /^\d{4}\.enc$/.test(f.name)) &&
                !segments[f.name]
              ) {
                segments[f.name] = f.id;
              }
            }
          }

          const thumbEntry = files.find((f) =>
            isEncrypted
              ? f.name === "t.enc"
              : f.name === "thumbnail.jpg" || f.name === "thumb.jpg"
          );
          const thumbFileId = manifest.thumbnailFileId || thumbEntry?.id;
          const spriteEntry = files.find((f) =>
            isEncrypted ? f.name === "s.enc" : f.name === "sprite.jpg"
          );
          const spriteFileId = manifest.spriteFileId || spriteEntry?.id;

          return {
            id: manifest.id || folder.id,
            folderId: folder.id,
            title: manifest.title || folder.name,
            createdAt: manifest.createdAt || folder.createdTime || new Date().toISOString(),
            duration: manifest.duration ?? 0,
            width: manifest.width,
            height: manifest.height,
            sizeBytes: manifest.sizeBytes,
            kind: isDirectPackaged ? "direct" : "hls",
            directFileId: isDirectPackaged ? manifest.directFileId : undefined,
            mimeType: manifest.mimeType || (isDirectPackaged ? "video/mp4" : undefined),
            encrypted: isEncrypted,
            manifest: {
              ...manifest,
              encrypted: isEncrypted,
              segments,
              thumbnailFileId: thumbFileId,
              spriteFileId,
            },
            thumbnailFileId: thumbFileId,
            thumbnailModifiedTime: thumbEntry?.modifiedTime,
            spriteFileId,
            sourceFileName: manifest.sourceFileName || folder.name,
          };
        } catch (error) {
          if (error instanceof Error && error.message === "AUTH_EXPIRED") {
            throw error;
          }
          scanFailures += 1;
          return null;
        }
      })
    );
    for (const item of batchResults) {
      if (item) fetchedNewItems.push(item);
    }
  }

  const activeFolderIds = new Set(folders.map((f) => f.id));
  const keptIndexedItems = Array.from(indexedByFolderId.values()).filter((item) =>
    activeFolderIds.has(item.folderId)
  );
  const allPackagedItems = [...keptIndexedItems, ...fetchedNewItems];

  // Step 3: If anything changed (new/deleted folders or first build), update library_index.enc in background
  const indexChanged =
    forceFullScan ||
    !rootSnapshot.libraryIndexFileId ||
    missingFolders.length > 0 ||
    keptIndexedItems.length !== indexedByFolderId.size;

  if (indexChanged && allPackagedItems.length > 0 && scanFailures === 0) {
    writeLibraryIndex(
      rootFolderId,
      allPackagedItems,
      accessToken,
      masterKey,
      rootSnapshot.libraryIndexFileId
    ).catch(() => undefined);
  }

  const directItems: VaultVideoItem[] = directVideos.map((file) => ({
    id: file.id,
    folderId: rootFolderId,
    title: file.name.replace(/\.[^.]+$/, ""),
    createdAt: file.createdTime || new Date().toISOString(),
    duration: 0,
    sizeBytes: file.size ? Number(file.size) : undefined,
    kind: "direct",
    encrypted: false,
    directFileId: file.id,
    mimeType: file.mimeType,
    sourceFileName: file.name,
  }));

  return [...allPackagedItems, ...directItems].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

export function buildDriveMediaUrl(fileId: string): string {
  return `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`;
}

const sortedSegmentNamesCache = new WeakMap<Record<string, string>, string[]>();

function getSortedSegmentNames(segMap: Record<string, string>): string[] {
  let cached = sortedSegmentNamesCache.get(segMap);
  if (!cached) {
    cached = Object.keys(segMap).sort();
    sortedSegmentNamesCache.set(segMap, cached);
  }
  return cached;
}

export function getSegmentUrlForTime(
  manifest: VaultManifest | undefined,
  durationSec: number,
  targetTimeSec = 0
): string | null {
  const segMap = manifest?.segments;
  if (!segMap) return null;
  const names = getSortedSegmentNames(segMap);
  if (names.length === 0) return null;

  let index = 0;
  if (targetTimeSec > 0 && durationSec > 0) {
    const ratio = Math.min(0.999, Math.max(0, targetTimeSec / durationSec));
    index = Math.min(names.length - 1, Math.floor(ratio * names.length));
  }
  const fileId = segMap[names[index]];
  return fileId ? buildDriveMediaUrl(fileId) : null;
}

// In-memory decrypted playlist text cache for instant replay / next-video prefetch
const MAX_PLAYLIST_CACHE = 120;
const playlistTextCache = new Map<string, Promise<string>>();

export function clearPlaylistCache(): void {
  playlistTextCache.clear();
}

export function getCacheSegmentUrls(
  manifest: VaultManifest | undefined,
  durationSec: number,
  startTimeSec = 0,
  lowCount = 0,
  highCount = 1
): string[] {
  const segMap = manifest?.segments;
  const count = highCount > 0 ? highCount : lowCount;
  if (!segMap || count <= 0) return [];
  const names = getSortedSegmentNames(segMap);
  if (names.length === 0) return [];

  let startIndex = 0;
  if (startTimeSec > 3 && durationSec > 0) {
    const ratio = Math.min(0.99, Math.max(0, startTimeSec / durationSec));
    startIndex = Math.max(
      0,
      Math.min(names.length - 1, Math.floor(ratio * names.length))
    );
  }

  const urls: string[] = [];
  const seen = new Set<string>();
  const pushIndex = (idx: number) => {
    const fid = segMap[names[idx]];
    if (!fid) return;
    const url = buildDriveMediaUrl(fid);
    if (!seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  };

  for (let i = startIndex; i < Math.min(names.length, startIndex + count); i += 1) {
    pushIndex(i);
  }
  if (startIndex > 0) {
    pushIndex(0);
  }
  return urls;
}

export function prefetchHlsPlaylist(
  manifest: VaultManifest,
  accessToken: string,
  masterKey: CryptoKey | null = null
): Promise<unknown> {
  if (!manifest.playlistFileId) return Promise.resolve();
  return fetchDecryptedPlaylistText(
    manifest.playlistFileId,
    Boolean(manifest.encrypted),
    accessToken,
    masterKey
  ).catch(() => undefined);
}

export async function prewarmVideoForInstantPlay(
  video: VaultVideoItem,
  accessToken: string,
  masterKey: CryptoKey | null,
  resumeTimeSec = 0,
  priority: "high" | "low" = "high"
): Promise<void> {
  if (!accessToken) return;
  if (video.kind === "manga") {
    const pages = video.manifest?.pages ?? [];
    if (pages.length === 0) return;
    const startPageIdx =
      resumeTimeSec >= 1
        ? Math.min(pages.length - 1, Math.max(0, Math.floor(resumeTimeSec) - 1))
        : 0;
    const tasks: Promise<unknown>[] = [];
    for (let i = startPageIdx; i < Math.min(pages.length, startPageIdx + 3); i += 1) {
      const p = pages[i];
      if (!p?.fileId) continue;
      tasks.push(
        driveFetchMangaPageUrl(
          p.fileId,
          accessToken,
          Boolean(video.encrypted),
          masterKey,
          p.mimeType || "image/jpeg",
          priority
        ).catch(() => undefined)
      );
    }
    await Promise.all(tasks);
    return;
  }

  if (video.kind === "hls" && video.manifest) {
    const tasks: Promise<unknown>[] = [
      prefetchHlsPlaylist(video.manifest, accessToken, masterKey),
    ];
    const targetUrl = getSegmentUrlForTime(video.manifest, video.duration, resumeTimeSec);
    if (targetUrl) {
      const segPromise = prefetchSegmentUrl(targetUrl, accessToken, priority, true);
      if (segPromise) tasks.push(segPromise.catch(() => undefined));
    }
    if (video.spriteFileId && priority === "high") {
      tasks.push(
        driveFetchCachedThumbnailUrl(
          video.spriteFileId,
          accessToken,
          Boolean(video.encrypted),
          masterKey,
          undefined,
          "low"
        ).catch(() => undefined)
      );
    }
    await Promise.all(tasks);
  }
}

export interface SegmentTimelineEntry {
  index: number;
  startSec: number;
  endSec: number;
  url: string;
}

export interface BuiltHlsSource {
  playlistUrl: string;
  objectUrlsToRevoke: string[];
  timeline: SegmentTimelineEntry[];
}

export async function fetchDecryptedPlaylistText(
  playlistFileId: string,
  encrypted: boolean,
  accessToken: string,
  masterKey: CryptoKey | null
): Promise<string> {
  if (encrypted && !masterKey) {
    throw new Error("Vault のロックを解除してください");
  }
  const existing = playlistTextCache.get(playlistFileId);
  if (existing) {
    playlistTextCache.delete(playlistFileId);
    playlistTextCache.set(playlistFileId, existing);
    return existing;
  }
  const promise = (async () => {
    // L2: Persistent iPad/browser IndexedDB encrypted playlist cache (0ms network!)
    let rawBytes = await getCachedPlaylistBytes(playlistFileId);
    if (!rawBytes) {
      rawBytes = await driveFetchBytes(playlistFileId, accessToken);
      putCachedPlaylistBytes(playlistFileId, rawBytes).catch(() => undefined);
    }
    if (encrypted) {
      if (!masterKey) throw new Error("Vault のロックを解除してください");
      return decryptAesGcmText(rawBytes, masterKey);
    }
    return new TextDecoder("utf-8").decode(rawBytes);
  })().catch((err) => {
    if (playlistTextCache.get(playlistFileId) === promise) {
      playlistTextCache.delete(playlistFileId);
    }
    throw err;
  });
  playlistTextCache.set(playlistFileId, promise);
  while (playlistTextCache.size > MAX_PLAYLIST_CACHE) {
    const oldestKey = playlistTextCache.keys().next().value;
    if (!oldestKey) break;
    playlistTextCache.delete(oldestKey);
  }
  return promise;
}

function rewriteSingleMediaPlaylist(
  playlistText: string,
  segments: Record<string, string>,
  hlsKeyBase64: string | undefined,
  objectUrlsToRevoke: string[]
): { mediaPlaylistUrl: string; timeline: SegmentTimelineEntry[] } {
  let keyUrl: string | undefined;
  if (hlsKeyBase64) {
    const keyBytes = base64ToUint8Array(hlsKeyBase64);
    const keyBuffer = keyBytes.buffer.slice(
      keyBytes.byteOffset,
      keyBytes.byteOffset + keyBytes.byteLength
    ) as ArrayBuffer;
    keyUrl = URL.createObjectURL(
      new Blob([keyBuffer], { type: "application/octet-stream" })
    );
    objectUrlsToRevoke.push(keyUrl);
  }

  const timeline: SegmentTimelineEntry[] = [];
  let cursorSec = 0;
  let pendingDuration = 0;

  const rewrittenLines = playlistText.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#EXT-X-KEY:") && keyUrl) {
      return line.replace(/URI="[^"]*"/, `URI="${keyUrl}"`);
    }
    if (trimmed.startsWith("#EXTINF:")) {
      const match = trimmed.match(/^#EXTINF:([0-9.]+)/);
      if (match) {
        pendingDuration = Number(match[1]) || 0;
      }
      return line;
    }
    if (trimmed.startsWith("#")) {
      return line;
    }
    const cleanName = trimmed.split("?")[0].split("/").pop() ?? trimmed;
    const segmentFileId = segments[trimmed] ?? segments[cleanName];
    if (!segmentFileId) {
      return line;
    }
    const segUrl = `${DRIVE_API_BASE}/files/${encodeURIComponent(segmentFileId)}?alt=media`;
    const dur = pendingDuration > 0 ? pendingDuration : 10;
    timeline.push({
      index: timeline.length,
      startSec: cursorSec,
      endSec: cursorSec + dur,
      url: segUrl,
    });
    cursorSec += dur;
    pendingDuration = 0;
    return segUrl;
  });

  const mediaPlaylistUrl = URL.createObjectURL(
    new Blob([rewrittenLines.join("\n")], {
      type: "application/vnd.apple.mpegurl",
    })
  );
  objectUrlsToRevoke.push(mediaPlaylistUrl);
  return { mediaPlaylistUrl, timeline };
}

export async function buildRewrittenHlsPlaylist(
  manifest: VaultManifest,
  accessToken: string,
  masterKey: CryptoKey | null = null
): Promise<BuiltHlsSource> {
  if (!manifest.playlistFileId) {
    throw new Error("HLS プレイリストが見つかりません");
  }
  const mainPlaylistFileId = manifest.playlistFileId;
  const mainSegments = manifest.segments ?? {};
  const objectUrlsToRevoke: string[] = [];
  const encrypted = Boolean(manifest.encrypted);

  try {
    // Always use single original rendition (no master playlist / ABR switching -> zero PTS drift or catch-up jumps)
    const playlistText = await fetchDecryptedPlaylistText(
      mainPlaylistFileId,
      encrypted,
      accessToken,
      masterKey
    );
    const { mediaPlaylistUrl, timeline } = rewriteSingleMediaPlaylist(
      playlistText,
      mainSegments,
      manifest.hlsKeyBase64,
      objectUrlsToRevoke
    );

    return {
      playlistUrl: mediaPlaylistUrl,
      objectUrlsToRevoke,
      timeline,
    };
  } catch (err) {
    for (const u of objectUrlsToRevoke) {
      URL.revokeObjectURL(u);
    }
    throw err;
  }
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "--:--";
  }
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}
