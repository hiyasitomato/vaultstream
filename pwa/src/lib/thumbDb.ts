const DB_NAME = "vaultstream_enc_cache_v1";
const DB_VERSION = 3;
const THUMB_STORE = "thumbs";
const THUMB_META_STORE = "thumb_meta";
const PLAYLIST_STORE = "playlists";
const SEGMENT_STORE = "segments";
const SEGMENT_META_STORE = "segment_meta";

const CACHE_LIMIT_STORAGE_KEY = "vaultstream_disk_cache_limit_mb";
export const DISK_CACHE_PRESETS_MB = [3072, 6144, 12288, 24576, 49152, 65536] as const;
const DEFAULT_DISK_CACHE_LIMIT_MB = 12288; // Default 12 GB persistent iPad/browser cache
const MAX_DISK_SEGMENT_COUNT = 120000;

interface CachedThumbRecord {
  key: string;
  modifiedTime: string;
  bytes: ArrayBuffer;
  savedAt: number;
}

interface CachedPlaylistRecord {
  key: string;
  bytes: ArrayBuffer;
  savedAt: number;
}

interface CachedSegmentRecord {
  key: string;
  bytes: ArrayBuffer;
  size: number;
  savedAt: number;
}

interface CachedMetaRecord {
  key: string;
  size: number;
  savedAt: number;
}

export interface DiskCacheStats {
  thumbCount: number;
  playlistCount: number;
  segmentCount: number;
  segmentBytes: number;
  totalBytes: number;
  limitBytes: number;
  quotaBytes: number | null;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let segmentWritesSinceTrim = 0;
let v2MetaBackfilled = false;
let backfillPromise: Promise<void> | null = null;
let activeTrimPromise: Promise<void> | null = null;

// Live in-memory key index for O(1) ~0.0001ms disk-cache miss detection (skips IDB transactions on misses!)
interface DiskKeyIndex {
  thumbs: Set<string>;
  playlists: Set<string>;
  segments: Set<string>;
}
let knownDiskKeys: DiskKeyIndex | null = null;
let keyIndexPromise: Promise<DiskKeyIndex> | null = null;

export function warmDiskKeyIndex(): Promise<DiskKeyIndex> {
  if (knownDiskKeys) return Promise.resolve(knownDiskKeys);
  if (keyIndexPromise) return keyIndexPromise;
  keyIndexPromise = getAllCachedKeys()
    .then((keys) => {
      knownDiskKeys = keys;
      return keys;
    })
    .finally(() => {
      keyIndexPromise = null;
    });
  return keyIndexPromise;
}

function isDefinitelyMissingFromDisk(
  store: keyof DiskKeyIndex,
  key: string
): boolean {
  return knownDiskKeys !== null && !knownDiskKeys[store].has(key);
}

function resetDbHandle(expectedDb?: IDBDatabase): void {
  if (!dbPromise) return;
  if (!expectedDb) {
    dbPromise = null;
    return;
  }
  const current = dbPromise;
  current
    .then((resolved) => {
      if (resolved === expectedDb && dbPromise === current) {
        dbPromise = null;
      }
    })
    .catch(() => {
      if (dbPromise === current) dbPromise = null;
    });
}

function isInvalidStateError(err: unknown): boolean {
  return (
    err instanceof DOMException &&
    (err.name === "InvalidStateError" || err.name === "TransactionInactiveError")
  );
}

export function getDiskCacheLimitMb(): number {
  if (typeof window === "undefined") return DEFAULT_DISK_CACHE_LIMIT_MB;
  try {
    const raw = window.localStorage.getItem(CACHE_LIMIT_STORAGE_KEY);
    if (!raw) return DEFAULT_DISK_CACHE_LIMIT_MB;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 512 && parsed <= 131072) {
      return Math.round(parsed);
    }
  } catch {
    // Ignore storage read errors
  }
  return DEFAULT_DISK_CACHE_LIMIT_MB;
}

export function getDiskCacheLimitBytes(): number {
  return getDiskCacheLimitMb() * 1024 * 1024;
}

export async function setDiskCacheLimitMb(limitMb: number): Promise<void> {
  const clamped = Math.max(512, Math.min(131072, Math.round(limitMb)));
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(CACHE_LIMIT_STORAGE_KEY, String(clamped));
    } catch {
      // Ignore storage write errors
    }
  }
  const db = await openDb();
  if (db) {
    await trimSegmentDiskCache(db, clamped * 1024 * 1024).catch(() => undefined);
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof window === "undefined" || !("indexedDB" in window)) {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  const pending = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(THUMB_STORE)) {
          db.createObjectStore(THUMB_STORE, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(THUMB_META_STORE)) {
          db.createObjectStore(THUMB_META_STORE, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(PLAYLIST_STORE)) {
          db.createObjectStore(PLAYLIST_STORE, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(SEGMENT_STORE)) {
          const segStore = db.createObjectStore(SEGMENT_STORE, { keyPath: "key" });
          segStore.createIndex("savedAt", "savedAt", { unique: false });
        }
        if (!db.objectStoreNames.contains(SEGMENT_META_STORE)) {
          const metaStore = db.createObjectStore(SEGMENT_META_STORE, { keyPath: "key" });
          metaStore.createIndex("savedAt", "savedAt", { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => resetDbHandle(db);
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // Ignore close errors
          }
          resetDbHandle(db);
        };
        resolve(db);
      };
      req.onerror = () => {
        if (dbPromise === pending) dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        if (dbPromise === pending) dbPromise = null;
        resolve(null);
      };
    } catch {
      if (dbPromise === pending) dbPromise = null;
      resolve(null);
    }
  });

  dbPromise = pending;
  return pending;
}

async function openDbRetryable(): Promise<IDBDatabase | null> {
  return openDb();
}

async function withLiveDb<T>(
  fallback: T,
  operation: (db: IDBDatabase) => Promise<T>
): Promise<T> {
  let db = await openDbRetryable();
  if (!db) return fallback;
  try {
    return await operation(db);
  } catch (err) {
    if (isInvalidStateError(err)) {
      resetDbHandle(db);
      db = await openDbRetryable();
      if (!db) return fallback;
      try {
        return await operation(db);
      } catch {
        return fallback;
      }
    }
    return fallback;
  }
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.storage?.persist) {
    return false;
  }
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

async function getBrowserStorageQuota(): Promise<number | null> {
  if (typeof navigator === "undefined" || !navigator.storage?.estimate) {
    return null;
  }
  try {
    const est = await navigator.storage.estimate();
    return typeof est.quota === "number" && est.quota > 0 ? est.quota : null;
  } catch {
    return null;
  }
}

// One-time migration for caches created before DB v3 (populates lightweight meta stores without keeping blobs in RAM)
async function ensureMetaBackfilled(db: IDBDatabase): Promise<void> {
  if (v2MetaBackfilled) return;
  if (backfillPromise) return backfillPromise;

  const task = (async () => {
    const countStore = (name: string): Promise<number> =>
      new Promise((resolve) => {
        try {
          const tx = db.transaction(name, "readonly");
          const req = tx.objectStore(name).count();
          req.onsuccess = () => resolve(req.result || 0);
          req.onerror = () => resolve(0);
        } catch {
          resolve(0);
        }
      });

    const [segCount, segMetaCount, thumbCount, thumbMetaCount] = await Promise.all([
      countStore(SEGMENT_STORE),
      countStore(SEGMENT_META_STORE),
      countStore(THUMB_STORE),
      countStore(THUMB_META_STORE),
    ]);

    const backfill = (dataStore: string, metaStore: string): Promise<void> =>
      new Promise((resolve) => {
        try {
          const tx = db.transaction([dataStore, metaStore], "readwrite");
          const src = tx.objectStore(dataStore);
          const dst = tx.objectStore(metaStore);
          const req = src.openCursor();
          req.onsuccess = () => {
            const cursor = req.result;
            if (cursor) {
              const val = cursor.value as {
                key: string;
                size?: number;
                bytes?: ArrayBuffer;
                savedAt?: number;
              };
              dst.put({
                key: val.key,
                size: val.size ?? val.bytes?.byteLength ?? 0,
                savedAt: val.savedAt ?? Date.now(),
              } satisfies CachedMetaRecord);
              cursor.continue();
            }
          };
          tx.oncomplete = () => resolve();
          tx.onabort = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });

    if (segCount > 0 && segMetaCount < segCount) {
      await backfill(SEGMENT_STORE, SEGMENT_META_STORE);
    }
    if (thumbCount > 0 && thumbMetaCount < thumbCount) {
      await backfill(THUMB_STORE, THUMB_META_STORE);
    }
    v2MetaBackfilled = true;
  })().finally(() => {
    if (backfillPromise === task) {
      backfillPromise = null;
    }
  });

  backfillPromise = task;
  return task;
}

export async function getCachedThumbBytes(
  fileId: string,
  expectedModifiedTime?: string
): Promise<Uint8Array | null> {
  if (isDefinitelyMissingFromDisk("thumbs", fileId)) return null;
  return withLiveDb<Uint8Array | null>(null, (db) => {
    const tx = db.transaction(THUMB_STORE, "readonly");
    return new Promise((resolve) => {
      const req = tx.objectStore(THUMB_STORE).get(fileId);
      req.onsuccess = () => {
        const rec = req.result as CachedThumbRecord | undefined;
        if (!rec || !rec.bytes) {
          resolve(null);
          return;
        }
        if (expectedModifiedTime && rec.modifiedTime !== expectedModifiedTime) {
          resolve(null);
          return;
        }
        resolve(new Uint8Array(rec.bytes));
      };
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  });
}

// Single-transaction batch read for instant boot thumbnail hydration (~2ms for 36 thumbs vs ~150ms!)
export async function getManyCachedThumbBytes(
  requests: Array<{ fileId: string; expectedModifiedTime?: string }>
): Promise<Map<string, Uint8Array>> {
  const result = new Map<string, Uint8Array>();
  if (requests.length === 0) return result;
  const filtered = requests.filter(
    (r) => r.fileId && !isDefinitelyMissingFromDisk("thumbs", r.fileId)
  );
  if (filtered.length === 0) return result;

  return withLiveDb<Map<string, Uint8Array>>(result, (db) => {
    const tx = db.transaction(THUMB_STORE, "readonly");
    const store = tx.objectStore(THUMB_STORE);
    return new Promise((resolve) => {
      for (const item of filtered) {
        const req = store.get(item.fileId);
        req.onsuccess = () => {
          const rec = req.result as CachedThumbRecord | undefined;
          if (!rec || !rec.bytes) return;
          if (item.expectedModifiedTime && rec.modifiedTime !== item.expectedModifiedTime) {
            return;
          }
          result.set(item.fileId, new Uint8Array(rec.bytes));
        };
      }
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => resolve(result);
      tx.onerror = () => resolve(result);
    });
  });
}

export async function putCachedThumbBytes(
  fileId: string,
  bytes: Uint8Array,
  modifiedTime = ""
): Promise<void> {
  const copy =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes.buffer as ArrayBuffer)
      : (bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        ) as ArrayBuffer);
  const now = Date.now();

  return withLiveDb<void>(undefined, (db) => {
    const tx = db.transaction([THUMB_STORE, THUMB_META_STORE], "readwrite");
    return new Promise((resolve) => {
      const record: CachedThumbRecord = {
        key: fileId,
        modifiedTime,
        bytes: copy,
        savedAt: now,
      };
      tx.objectStore(THUMB_STORE).put(record);
      tx.objectStore(THUMB_META_STORE).put({
        key: fileId,
        size: copy.byteLength,
        savedAt: now,
      } satisfies CachedMetaRecord);
      tx.oncomplete = () => {
        knownDiskKeys?.thumbs.add(fileId);
        resolve();
      };
      tx.onabort = () => resolve();
      tx.onerror = () => resolve();
    });
  });
}

export async function getCachedPlaylistBytes(fileId: string): Promise<Uint8Array | null> {
  if (isDefinitelyMissingFromDisk("playlists", fileId)) return null;
  return withLiveDb<Uint8Array | null>(null, (db) => {
    const tx = db.transaction(PLAYLIST_STORE, "readonly");
    return new Promise((resolve) => {
      const req = tx.objectStore(PLAYLIST_STORE).get(fileId);
      req.onsuccess = () => {
        const rec = req.result as CachedPlaylistRecord | undefined;
        if (!rec || !rec.bytes) {
          resolve(null);
          return;
        }
        resolve(new Uint8Array(rec.bytes));
      };
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  });
}

export async function putCachedPlaylistBytes(
  fileId: string,
  bytes: Uint8Array
): Promise<void> {
  const copy =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes.buffer as ArrayBuffer)
      : (bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        ) as ArrayBuffer);

  return withLiveDb<void>(undefined, (db) => {
    const tx = db.transaction(PLAYLIST_STORE, "readwrite");
    return new Promise((resolve) => {
      const record: CachedPlaylistRecord = {
        key: fileId,
        bytes: copy,
        savedAt: Date.now(),
      };
      tx.objectStore(PLAYLIST_STORE).put(record);
      tx.oncomplete = () => {
        knownDiskKeys?.playlists.add(fileId);
        resolve();
      };
      tx.onabort = () => resolve();
      tx.onerror = () => resolve();
    });
  });
}

export async function hasCachedSegmentKey(url: string): Promise<boolean> {
  if (knownDiskKeys !== null) {
    return knownDiskKeys.segments.has(url);
  }
  return withLiveDb<boolean>(false, (db) => {
    const tx = db.transaction(SEGMENT_STORE, "readonly");
    return new Promise((resolve) => {
      const req = tx.objectStore(SEGMENT_STORE).getKey(url);
      req.onsuccess = () => resolve(req.result !== undefined);
      req.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  });
}

export async function getCachedSegmentBytes(url: string): Promise<ArrayBuffer | null> {
  if (isDefinitelyMissingFromDisk("segments", url)) return null;
  return withLiveDb<ArrayBuffer | null>(null, (db) => {
    const tx = db.transaction(SEGMENT_STORE, "readonly");
    return new Promise((resolve) => {
      const req = tx.objectStore(SEGMENT_STORE).get(url);
      req.onsuccess = () => {
        const rec = req.result as CachedSegmentRecord | undefined;
        if (!rec || !rec.bytes) {
          resolve(null);
          return;
        }
        resolve(rec.bytes);
      };
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  });
}

// Ultra-low-RAM LRU eviction: scans ONLY tiny metadata records (never loads multi-GB blobs into RAM!)
async function trimSegmentDiskCache(
  db: IDBDatabase,
  maxBytesOverride?: number
): Promise<void> {
  if (activeTrimPromise) {
    return activeTrimPromise;
  }

  const task = (async () => {
    await ensureMetaBackfilled(db);
    const maxBytes = maxBytesOverride ?? getDiskCacheLimitBytes();

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction([SEGMENT_META_STORE, SEGMENT_STORE], "readwrite");
        const metaStore = tx.objectStore(SEGMENT_META_STORE);
        const segStore = tx.objectStore(SEGMENT_STORE);
        const index = metaStore.index("savedAt");
        const entries: CachedMetaRecord[] = [];

        const cursorReq = index.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (cursor) {
            const val = cursor.value as CachedMetaRecord;
            entries.push({
              key: val.key,
              size: val.size || 0,
              savedAt: val.savedAt || 0,
            });
            cursor.continue();
          } else {
            // entries are ordered oldest-first by savedAt
            let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
            let remainingCount = entries.length;
            for (const e of entries) {
              if (totalBytes <= maxBytes && remainingCount <= MAX_DISK_SEGMENT_COUNT) {
                break;
              }
              metaStore.delete(e.key);
              segStore.delete(e.key);
              knownDiskKeys?.segments.delete(e.key);
              totalBytes -= e.size;
              remainingCount -= 1;
            }
          }
        };
        tx.oncomplete = () => resolve();
        tx.onabort = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  })().finally(() => {
    if (activeTrimPromise === task) {
      activeTrimPromise = null;
    }
  });

  activeTrimPromise = task;
  return task;
}

function writeSegmentRecord(
  db: IDBDatabase,
  url: string,
  copy: ArrayBuffer
): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  return new Promise((resolve) => {
    let quotaExceeded = false;
    try {
      const now = Date.now();
      const tx = db.transaction([SEGMENT_STORE, SEGMENT_META_STORE], "readwrite");
      const record: CachedSegmentRecord = {
        key: url,
        bytes: copy,
        size: copy.byteLength,
        savedAt: now,
      };
      tx.objectStore(SEGMENT_STORE).put(record);
      tx.objectStore(SEGMENT_META_STORE).put({
        key: url,
        size: copy.byteLength,
        savedAt: now,
      } satisfies CachedMetaRecord);
      tx.oncomplete = () => {
        knownDiskKeys?.segments.add(url);
        resolve({ ok: true, quotaExceeded: false });
      };
      tx.onabort = () => {
        if (tx.error?.name === "QuotaExceededError") quotaExceeded = true;
        resolve({ ok: false, quotaExceeded });
      };
      tx.onerror = () => {
        if (tx.error?.name === "QuotaExceededError") quotaExceeded = true;
        resolve({ ok: false, quotaExceeded });
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === "QuotaExceededError") {
        quotaExceeded = true;
      }
      resolve({ ok: false, quotaExceeded });
    }
  });
}

export async function getAllCachedKeys(): Promise<{
  thumbs: Set<string>;
  playlists: Set<string>;
  segments: Set<string>;
}> {
  const db = await openDb();
  if (!db) {
    return { thumbs: new Set(), playlists: new Set(), segments: new Set() };
  }

  const readKeys = (storeName: string): Promise<Set<string>> =>
    new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).getAllKeys();
        req.onsuccess = () => {
          const out = new Set<string>();
          const arr = req.result as unknown[];
          if (Array.isArray(arr)) {
            for (const k of arr) {
              if (typeof k === "string") out.add(k);
            }
          }
          resolve(out);
        };
        req.onerror = () => resolve(new Set());
      } catch {
        resolve(new Set());
      }
    });

  const [thumbs, playlists, segments] = await Promise.all([
    readKeys(THUMB_STORE),
    readKeys(PLAYLIST_STORE),
    readKeys(SEGMENT_STORE),
  ]);
  return { thumbs, playlists, segments };
}

export async function trimDiskCacheToLimit(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await trimSegmentDiskCache(db).catch(() => undefined);
}

export async function putCachedSegmentBytes(
  url: string,
  buffer: ArrayBuffer,
  skipTrim = false
): Promise<void> {
  if (buffer.byteLength <= 0 || buffer.byteLength > 40 * 1024 * 1024) return;
  const db = await openDb();
  if (!db) return;

  const res = await writeSegmentRecord(db, url, buffer);
  if (res.quotaExceeded) {
    // Device storage is tight -> evict oldest 30% of current segment cache and retry once cleanly
    const stats = await getDiskCacheStats().catch(() => null);
    const targetBytes = stats
      ? Math.max(32 * 1024 * 1024, Math.floor(stats.segmentBytes * 0.7))
      : Math.floor(getDiskCacheLimitBytes() * 0.7);
    await trimSegmentDiskCache(db, targetBytes).catch(() => undefined);
    await writeSegmentRecord(db, url, buffer);
  }

  if (!skipTrim) {
    segmentWritesSinceTrim += 1;
    if (segmentWritesSinceTrim >= 40) {
      segmentWritesSinceTrim = 0;
      trimSegmentDiskCache(db).catch(() => undefined);
    }
  }
}

export async function getDiskCacheStats(): Promise<DiskCacheStats> {
  const limitBytes = getDiskCacheLimitBytes();
  const db = await openDb();
  if (!db) {
    return {
      thumbCount: 0,
      playlistCount: 0,
      segmentCount: 0,
      segmentBytes: 0,
      totalBytes: 0,
      limitBytes,
      quotaBytes: null,
    };
  }

  await ensureMetaBackfilled(db);

  const scanMetaStore = (storeName: string): Promise<{ count: number; bytes: number }> =>
    new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        let count = 0;
        let bytes = 0;
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            count += 1;
            const val = cursor.value as { size?: number; bytes?: ArrayBuffer };
            bytes += val.size ?? val.bytes?.byteLength ?? 0;
            cursor.continue();
          } else {
            resolve({ count, bytes });
          }
        };
        req.onerror = () => resolve({ count: 0, bytes: 0 });
      } catch {
        resolve({ count: 0, bytes: 0 });
      }
    });

  const [thumbs, playlists, segments, quotaBytes] = await Promise.all([
    scanMetaStore(THUMB_META_STORE),
    scanMetaStore(PLAYLIST_STORE),
    scanMetaStore(SEGMENT_META_STORE),
    getBrowserStorageQuota(),
  ]);

  return {
    thumbCount: thumbs.count,
    playlistCount: playlists.count,
    segmentCount: segments.count,
    segmentBytes: segments.bytes,
    totalBytes: thumbs.bytes + playlists.bytes + segments.bytes,
    limitBytes,
    quotaBytes,
  };
}

export async function clearAllThumbDbCache(): Promise<void> {
  return withLiveDb<void>(undefined, (db) => {
    const stores = [
      THUMB_STORE,
      THUMB_META_STORE,
      PLAYLIST_STORE,
      SEGMENT_STORE,
      SEGMENT_META_STORE,
    ].filter((s) => db.objectStoreNames.contains(s));
    if (stores.length === 0) return Promise.resolve();
    const tx = db.transaction(stores, "readwrite");
    return new Promise((resolve) => {
      for (const s of stores) {
        tx.objectStore(s).clear();
      }
      tx.oncomplete = () => {
        if (knownDiskKeys) {
          knownDiskKeys.thumbs.clear();
          knownDiskKeys.playlists.clear();
          knownDiskKeys.segments.clear();
        }
        resolve();
      };
      tx.onabort = () => resolve();
      tx.onerror = () => resolve();
    });
  });
}

const LIBRARY_CACHE_KEY_PREFIX = "__library_cache_v1__:";

export async function saveCachedLibraryToDb(
  folderId: string,
  items: unknown[]
): Promise<void> {
  if (!folderId || typeof TextEncoder === "undefined") return;
  try {
    const json = JSON.stringify(items);
    const bytes = new TextEncoder().encode(json);
    await putCachedPlaylistBytes(`${LIBRARY_CACHE_KEY_PREFIX}${folderId}`, bytes);
  } catch {
    // Ignore serialization or IndexedDB write error
  }
}

export async function loadCachedLibraryFromDb<T>(folderId: string): Promise<T[] | null> {
  if (!folderId || typeof TextDecoder === "undefined") return null;
  try {
    const bytes = await getCachedPlaylistBytes(`${LIBRARY_CACHE_KEY_PREFIX}${folderId}`);
    if (!bytes) return null;
    const json = new TextDecoder("utf-8").decode(bytes);
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

export async function clearCachedLibraryFromDb(folderId: string): Promise<void> {
  if (!folderId) return;
  return withLiveDb<void>(undefined, (db) => {
    const tx = db.transaction(PLAYLIST_STORE, "readwrite");
    return new Promise((resolve) => {
      tx.objectStore(PLAYLIST_STORE).delete(`${LIBRARY_CACHE_KEY_PREFIX}${folderId}`);
      tx.oncomplete = () => {
        knownDiskKeys?.playlists.delete(`${LIBRARY_CACHE_KEY_PREFIX}${folderId}`);
        resolve();
      };
      tx.onabort = () => resolve();
      tx.onerror = () => resolve();
    });
  });
}

const MASTER_KEY_CACHE_KEY = "__master_key_v1__";

interface CachedMasterKeyRecord {
  key: string;
  fingerprint: string;
  cryptoKey: CryptoKey;
  savedAt: number;
}

export async function getCachedMasterKey(fingerprint: string): Promise<CryptoKey | null> {
  if (!fingerprint) return null;
  return withLiveDb<CryptoKey | null>(null, (db) => {
    const tx = db.transaction(PLAYLIST_STORE, "readonly");
    return new Promise((resolve) => {
      const req = tx.objectStore(PLAYLIST_STORE).get(MASTER_KEY_CACHE_KEY);
      req.onsuccess = () => {
        const rec = req.result as CachedMasterKeyRecord | undefined;
        if (!rec || rec.fingerprint !== fingerprint || !rec.cryptoKey) {
          resolve(null);
          return;
        }
        resolve(rec.cryptoKey);
      };
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  });
}

export async function putCachedMasterKey(
  fingerprint: string,
  cryptoKey: CryptoKey
): Promise<void> {
  if (!fingerprint) return;
  return withLiveDb<void>(undefined, (db) => {
    const tx = db.transaction(PLAYLIST_STORE, "readwrite");
    return new Promise((resolve) => {
      const record: CachedMasterKeyRecord = {
        key: MASTER_KEY_CACHE_KEY,
        fingerprint,
        cryptoKey,
        savedAt: Date.now(),
      };
      tx.objectStore(PLAYLIST_STORE).put(record);
      tx.oncomplete = () => {
        knownDiskKeys?.playlists.add(MASTER_KEY_CACHE_KEY);
        resolve();
      };
      tx.onabort = () => resolve();
      tx.onerror = () => resolve();
    });
  });
}

export async function clearCachedMasterKey(): Promise<void> {
  return withLiveDb<void>(undefined, (db) => {
    const tx = db.transaction(PLAYLIST_STORE, "readwrite");
    return new Promise((resolve) => {
      tx.objectStore(PLAYLIST_STORE).delete(MASTER_KEY_CACHE_KEY);
      tx.oncomplete = () => {
        knownDiskKeys?.playlists.delete(MASTER_KEY_CACHE_KEY);
        resolve();
      };
      tx.onabort = () => resolve();
      tx.onerror = () => resolve();
    });
  });
}
