import type Hls from "hls.js";
import type {
  FragmentLoaderConstructor,
  FragmentLoaderContext,
  HlsConfig,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderContext,
  LoaderStats,
} from "hls.js";
import {
  getCachedSegmentBytes,
  hasCachedSegmentKey,
  putCachedSegmentBytes,
} from "./thumbDb";

function isConstrainedMemoryDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isTouchApple =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isMobileUa = /Android|Mobile/i.test(ua);
  const lowMem =
    typeof (navigator as Navigator & { deviceMemory?: number }).deviceMemory === "number" &&
    ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8) <= 4;
  return isTouchApple || isMobileUa || lowMem;
}

const CONSTRAINED_DEVICE = isConstrainedMemoryDevice();
const MAX_CACHED_SEGMENTS = CONSTRAINED_DEVICE ? 120 : 300;
const MAX_CACHE_BYTES = (CONSTRAINED_DEVICE ? 128 : 384) * 1024 * 1024; // RAM-safe L1 LRU (paired with multi-GB L2 IndexedDB SSD cache)

interface CachedSegmentEntry {
  data: ArrayBuffer;
  size: number;
}

interface InFlightEntry {
  promise: Promise<ArrayBuffer>;
  controller: AbortController;
  priority: "low" | "high";
}

const segmentLruCache = new Map<string, CachedSegmentEntry>();
const inFlightPrefetches = new Map<string, InFlightEntry>();
let totalCachedBytes = 0;
let activeMainLoads = 0;

export function isMainSegmentLoading(): boolean {
  return activeMainLoads > 0;
}

export function hasSegmentCache(url: string): boolean {
  return segmentLruCache.has(url);
}

function evictIfNeeded(): void {
  while (
    segmentLruCache.size > MAX_CACHED_SEGMENTS ||
    totalCachedBytes > MAX_CACHE_BYTES
  ) {
    const oldestKey = segmentLruCache.keys().next().value;
    if (!oldestKey) break;
    const entry = segmentLruCache.get(oldestKey);
    if (entry) {
      totalCachedBytes -= entry.size;
      segmentLruCache.delete(oldestKey);
    }
  }
}

export function putSegmentCache(url: string, data: ArrayBuffer): void {
  if (!url.startsWith("https://www.googleapis.com/")) return;
  if (data.byteLength <= 0 || data.byteLength > 35 * 1024 * 1024) return;

  const existing = segmentLruCache.get(url);
  if (existing) {
    totalCachedBytes -= existing.size;
    segmentLruCache.delete(url);
  }
  segmentLruCache.set(url, { data, size: data.byteLength });
  totalCachedBytes += data.byteLength;
  evictIfNeeded();
}

export function getSegmentCache(url: string): ArrayBuffer | null {
  const entry = segmentLruCache.get(url);
  if (!entry) return null;
  segmentLruCache.delete(url);
  segmentLruCache.set(url, entry);
  return entry.data;
}

export function abortLowPriorityPrefetches(keepUrl?: string): void {
  for (const [url, entry] of inFlightPrefetches.entries()) {
    if (entry.priority === "low" && url !== keepUrl) {
      entry.controller.abort();
      inFlightPrefetches.delete(url);
    }
  }
}

export function clearSegmentCache(): void {
  for (const entry of inFlightPrefetches.values()) {
    entry.controller.abort();
  }
  segmentLruCache.clear();
  inFlightPrefetches.clear();
  totalCachedBytes = 0;
}

export function prefetchSegmentUrl(
  url: string,
  accessToken: string,
  priority: "low" | "high" = "low",
  persistToDisk = true
): Promise<ArrayBuffer> | null {
  if (!url || !accessToken) return null;
  const cached = getSegmentCache(url);
  if (cached) return Promise.resolve(cached);

  const existing = inFlightPrefetches.get(url);
  if (existing) return existing.promise;

  const controller = new AbortController();
  const promise = (async () => {
    // Check persistent iPad IndexedDB cache first (0ms network!)
    const diskHit = await getCachedSegmentBytes(url);
    if (controller.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (diskHit) {
      putSegmentCache(url, diskHit);
      return diskHit;
    }

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      signal: controller.signal,
      priority,
    } as RequestInit);
    if (!res.ok) {
      throw new Error(`Prefetch HTTP ${res.status}`);
    }
    const buf = await res.arrayBuffer();
    if (controller.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    putSegmentCache(url, buf);
    if (persistToDisk) {
      putCachedSegmentBytes(url, buf).catch(() => undefined);
    }
    return buf;
  })().finally(() => {
    const cur = inFlightPrefetches.get(url);
    if (cur && cur.controller === controller) {
      inFlightPrefetches.delete(url);
    }
  });

  promise.catch(() => undefined);
  inFlightPrefetches.set(url, { promise, controller, priority });
  return promise;
}

/**
 * Bulk background disk-only cache warmer (used by the iPad Cache Builder).
 * Skips already-cached segments in <0.5ms without touching L1 RAM, allowing 3GB-12GB
 * preloading on iPadOS with near-zero memory usage!
 */
export async function cacheSegmentToDiskOnly(
  url: string,
  accessToken: string
): Promise<number> {
  if (!url || !accessToken) return 0;

  if (await hasCachedSegmentKey(url)) {
    return 0;
  }

  const ramHit = getSegmentCache(url);
  if (ramHit) {
    await putCachedSegmentBytes(url, ramHit);
    return ramHit.byteLength;
  }

  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    priority: "low",
  } as RequestInit);
  if (!res.ok) {
    throw new Error(`DiskCache HTTP ${res.status}`);
  }
  const buf = await res.arrayBuffer();
  await putCachedSegmentBytes(url, buf);
  return buf.byteLength;
}

/**
 * Fast LRU-Cached Fragment Loader for hls.js using hardware WebCrypto AES-128 decryption.
 * - Uses native XHR/Fetch whole-segment delivery so hls.js stays on hardware WebCrypto AES
 *   (avoids slow JS SoftwareAES!).
 * - Aborts unrelated low-priority prefetches so the active seek/play segment gets 100% bandwidth.
 */
export function createCachedDriveFragmentLoader(
  accessToken: string,
  HlsClass: typeof Hls
): FragmentLoaderConstructor {
  const BaseLoader = HlsClass.DefaultConfig.loader;

  class CachedDriveFragmentLoader extends BaseLoader {
    private loadSeq = 0;
    private activeRelease: (() => void) | null = null;
    private isDestroying = false;

    constructor(config: HlsConfig) {
      super(config);
    }

    private cleanupLocalState(): void {
      this.loadSeq += 1;
      if (this.activeRelease) {
        const rel = this.activeRelease;
        this.activeRelease = null;
        rel();
      }
    }

    override abort(): void {
      this.cleanupLocalState();
      if (this.isDestroying) return;
      super.abort();
    }

    override destroy(): void {
      if (this.isDestroying) return;
      this.isDestroying = true;
      this.cleanupLocalState();
      try {
        super.destroy();
      } finally {
        this.isDestroying = false;
      }
    }

    override load(
      context: FragmentLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<FragmentLoaderContext>
    ): void {
      this.loadSeq += 1;
      const seq = this.loadSeq;
      if (this.activeRelease) {
        const rel = this.activeRelease;
        this.activeRelease = null;
        rel();
      }
      const url = context.url;

      if (!url.startsWith("https://www.googleapis.com/")) {
        super.load(
          context,
          config,
          callbacks as unknown as LoaderCallbacks<LoaderContext>
        );
        return;
      }

      const deliverBuffer = (buffer: ArrayBuffer) => {
        if (seq !== this.loadSeq) return;
        const now = performance.now();
        const stats: LoaderStats = {
          aborted: false,
          loaded: buffer.byteLength,
          retry: 0,
          total: buffer.byteLength,
          chunkCount: 1,
          bwEstimate: 30_000_000,
          loading: { start: now, first: now, end: now + 1 },
          parsing: { start: 0, end: 0 },
          buffering: { start: 0, first: 0, end: 0 },
        };
        callbacks.onSuccess(
          { url, data: buffer.slice(0) },
          stats,
          context,
          null
        );
      };

      // 1. Instant 0ms hit from L1 RAM cache
      const cached = getSegmentCache(url);
      if (cached) {
        queueMicrotask(() => deliverBuffer(cached));
        return;
      }

      // 2. Join already-running prefetch (zero duplicate download)
      const inFlight = inFlightPrefetches.get(url);
      if (inFlight) {
        inFlight.priority = "high";
        abortLowPriorityPrefetches(url);
        inFlight.promise
          .then((buf) => deliverBuffer(buf))
          .catch(() => {
            if (seq === this.loadSeq) {
              this.loadWithCacheHook(context, config, callbacks, seq);
            }
          });
        return;
      }

      // 3. Check persistent L2 iPad IndexedDB cache (~2ms, survives app restarts!) before hitting Google Drive
      getCachedSegmentBytes(url)
        .then((diskBuf) => {
          if (seq !== this.loadSeq) return;
          if (diskBuf) {
            putSegmentCache(url, diskBuf);
            deliverBuffer(diskBuf);
            return;
          }
          // 4. Cache miss -> free bandwidth and fetch from Google Drive
          abortLowPriorityPrefetches(url);
          this.loadWithCacheHook(context, config, callbacks, seq);
        })
        .catch(() => {
          if (seq === this.loadSeq) {
            abortLowPriorityPrefetches(url);
            this.loadWithCacheHook(context, config, callbacks, seq);
          }
        });
    }

    private loadWithCacheHook(
      context: FragmentLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<FragmentLoaderContext>,
      seq: number
    ): void {
      if (seq !== this.loadSeq) return;
      activeMainLoads += 1;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          activeMainLoads = Math.max(0, activeMainLoads - 1);
          if (this.activeRelease === release) {
            this.activeRelease = null;
          }
        }
      };
      this.activeRelease = release;

      const wrappedCallbacks: LoaderCallbacks<FragmentLoaderContext> = {
        ...callbacks,
        onSuccess: (response, stats, ctx, networkDetails) => {
          release();
          if (response.data instanceof ArrayBuffer) {
            const copy = response.data.slice(0);
            putSegmentCache(ctx.url, copy);
            // Persist encrypted segment to iPad IndexedDB for instant replay on future launches!
            putCachedSegmentBytes(ctx.url, copy).catch(() => undefined);
          }
          callbacks.onSuccess(response, stats, ctx, networkDetails);
        },
        onError: (response, ctx, networkDetails, stats) => {
          release();
          callbacks.onError(response, ctx, networkDetails, stats);
        },
        onTimeout: (stats, ctx, networkDetails) => {
          release();
          callbacks.onTimeout(stats, ctx, networkDetails);
        },
        onAbort: (stats, ctx, networkDetails) => {
          release();
          if (!this.isDestroying && callbacks.onAbort) {
            callbacks.onAbort(stats, ctx, networkDetails);
          }
        },
      };
      void accessToken;
      try {
        super.load(
          context,
          config,
          wrappedCallbacks as unknown as LoaderCallbacks<LoaderContext>
        );
      } catch (err) {
        release();
        throw err;
      }
    }
  }

  return CachedDriveFragmentLoader as unknown as FragmentLoaderConstructor;
}
