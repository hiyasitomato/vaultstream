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
  promotedByMain: number;
}

const segmentLruCache = new Map<string, CachedSegmentEntry>();
const inFlightPrefetches = new Map<string, InFlightEntry>();
const inFlightMainLoads = new Map<string, Promise<ArrayBuffer>>();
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
    if (entry.priority === "low" && entry.promotedByMain <= 0 && url !== keepUrl) {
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

  // Deduplicate against an already-running main HLS XHR download!
  const mainRunning = inFlightMainLoads.get(url);
  if (mainRunning) return mainRunning;

  const existing = inFlightPrefetches.get(url);
  if (existing) {
    if (priority === "high" && existing.priority !== "high") {
      existing.priority = "high";
    }
    return existing.promise;
  }

  const controller = new AbortController();
  const entry: InFlightEntry = {
    promise: Promise.resolve(new ArrayBuffer(0)),
    controller,
    priority,
    promotedByMain: 0,
  };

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
      await res.body?.cancel().catch(() => undefined);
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
  entry.promise = promise;
  inFlightPrefetches.set(url, entry);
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
    await res.body?.cancel().catch(() => undefined);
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
 * - Deduplicates against both in-flight prefetches AND in-flight main loads.
 * - Aborts unrelated low-priority prefetches immediately so active seek/play gets 100% bandwidth.
 */
export function createCachedDriveFragmentLoader(
  _accessToken: string,
  HlsClass: typeof Hls,
  trackMainLoad = true
): FragmentLoaderConstructor {
  const BaseLoader = HlsClass.DefaultConfig.loader;

  class CachedDriveFragmentLoader extends BaseLoader {
    private loadSeq = 0;
    private activeRelease: (() => void) | null = null;
    private joinedPrefetchCleanup: (() => void) | null = null;
    private isDestroying = false;

    constructor(config: HlsConfig) {
      super(config);
    }

    private cleanupLocalState(): void {
      this.loadSeq += 1;
      if (this.joinedPrefetchCleanup) {
        const clean = this.joinedPrefetchCleanup;
        this.joinedPrefetchCleanup = null;
        clean();
      }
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
      this.cleanupLocalState();
      const seq = this.loadSeq;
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
        if (seq !== this.loadSeq || this.isDestroying) return;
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

      // 2. Join an already-running main XHR load for the same URL (e.g. preview + main)
      const runningMain = inFlightMainLoads.get(url);
      if (runningMain) {
        runningMain
          .then((buf) => deliverBuffer(buf))
          .catch(() => {
            if (seq === this.loadSeq && !this.isDestroying) {
              this.loadWithCacheHook(context, config, callbacks, seq);
            }
          });
        return;
      }

      // 3. Join already-running prefetch (zero duplicate download, with safe abort release!)
      const inFlight = inFlightPrefetches.get(url);
      if (inFlight) {
        if (trackMainLoad) {
          inFlight.promotedByMain += 1;
          activeMainLoads += 1;
          let releasedJoin = false;
          const releaseJoin = () => {
            if (releasedJoin) return;
            releasedJoin = true;
            inFlight.promotedByMain = Math.max(0, inFlight.promotedByMain - 1);
            activeMainLoads = Math.max(0, activeMainLoads - 1);
            if (this.joinedPrefetchCleanup === releaseJoin) {
              this.joinedPrefetchCleanup = null;
            }
          };
          this.joinedPrefetchCleanup = releaseJoin;
          abortLowPriorityPrefetches(url);
          inFlight.promise
            .then((buf) => {
              releaseJoin();
              deliverBuffer(buf);
            })
            .catch(() => {
              releaseJoin();
              if (seq === this.loadSeq && !this.isDestroying) {
                this.loadWithCacheHook(context, config, callbacks, seq);
              }
            });
        } else {
          inFlight.promise
            .then((buf) => deliverBuffer(buf))
            .catch(() => {
              if (seq === this.loadSeq && !this.isDestroying) {
                this.loadWithCacheHook(context, config, callbacks, seq);
              }
            });
        }
        return;
      }

      // 4. Free background bandwidth early on main loads before disk/network check
      if (trackMainLoad) {
        abortLowPriorityPrefetches(url);
      }

      // 5. Check persistent L2 iPad IndexedDB cache (~2ms, survives app restarts!) before hitting Google Drive
      getCachedSegmentBytes(url)
        .then((diskBuf) => {
          if (seq !== this.loadSeq || this.isDestroying) return;
          if (diskBuf) {
            putSegmentCache(url, diskBuf);
            deliverBuffer(diskBuf);
            return;
          }
          this.loadWithCacheHook(context, config, callbacks, seq);
        })
        .catch(() => {
          if (seq === this.loadSeq && !this.isDestroying) {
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
      if (seq !== this.loadSeq || this.isDestroying) return;
      if (trackMainLoad) {
        activeMainLoads += 1;
      }
      let resolveMain!: (buf: ArrayBuffer) => void;
      let rejectMain!: (err: unknown) => void;
      const mainPromise = new Promise<ArrayBuffer>((res, rej) => {
        resolveMain = res;
        rejectMain = rej;
      });
      mainPromise.catch(() => undefined);
      const url = context.url;
      if (!inFlightMainLoads.has(url)) {
        inFlightMainLoads.set(url, mainPromise);
      }

      let settled = false;
      const release = (result?: ArrayBuffer, err?: unknown) => {
        if (settled) return;
        settled = true;
        if (trackMainLoad) {
          activeMainLoads = Math.max(0, activeMainLoads - 1);
        }
        if (this.activeRelease === releaseOnAbort) {
          this.activeRelease = null;
        }
        if (inFlightMainLoads.get(url) === mainPromise) {
          inFlightMainLoads.delete(url);
        }
        if (result) {
          resolveMain(result);
        } else {
          rejectMain(err ?? new DOMException("Aborted", "AbortError"));
        }
      };
      const releaseOnAbort = () => release();
      this.activeRelease = releaseOnAbort;

      const wrappedCallbacks: LoaderCallbacks<FragmentLoaderContext> = {
        ...callbacks,
        onSuccess: (response, stats, ctx, networkDetails) => {
          let cachedBuf: ArrayBuffer | undefined;
          if (response.data instanceof ArrayBuffer) {
            cachedBuf = response.data.slice(0);
            putSegmentCache(ctx.url, cachedBuf);
            putCachedSegmentBytes(ctx.url, cachedBuf).catch(() => undefined);
          }
          release(cachedBuf);
          callbacks.onSuccess(response, stats, ctx, networkDetails);
        },
        onError: (response, ctx, networkDetails, stats) => {
          release(undefined, new Error(`HTTP ${response.code}`));
          callbacks.onError(response, ctx, networkDetails, stats);
        },
        onTimeout: (stats, ctx, networkDetails) => {
          release(undefined, new Error("Timeout"));
          callbacks.onTimeout(stats, ctx, networkDetails);
        },
        onAbort: (stats, ctx, networkDetails) => {
          release();
          if (!this.isDestroying && callbacks.onAbort) {
            callbacks.onAbort(stats, ctx, networkDetails);
          }
        },
      };
      try {
        super.load(
          context,
          config,
          wrappedCallbacks as unknown as LoaderCallbacks<LoaderContext>
        );
      } catch (err) {
        release(undefined, err);
        throw err;
      }
    }
  }

  return CachedDriveFragmentLoader as unknown as FragmentLoaderConstructor;
}
