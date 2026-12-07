const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers":
    "Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition",
};

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
};

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_REDIRECT_HOPS = 5;
const MAX_M3U8_BYTES = 512 * 1024;
const UPSTREAM_TIMEOUT_MS = 25_000;

function isPrivateIpv4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

function isPrivateOrBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost")
  ) {
    return true;
  }

  // IPv6 literals (always contain ':')
  if (host.includes(":")) {
    if (
      host === "::" ||
      host === "::1" ||
      /^fe[89ab][0-9a-f]:/i.test(host) ||
      /^f[cd][0-9a-f]{0,2}:/i.test(host) ||
      host.startsWith("ff") ||
      host.startsWith("64:ff9b:") ||
      host.startsWith("100::")
    ) {
      return true;
    }
    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (host.startsWith("::ffff:")) {
      const tail = host.slice(7);
      const mappedIpv4 = tail.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      if (mappedIpv4) {
        return isPrivateIpv4(Number(mappedIpv4[1]), Number(mappedIpv4[2]));
      }
      // Block hex-encoded ::ffff:xxxx:xxxx conservatively unless clearly public
      return true;
    }
  }

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    return isPrivateIpv4(Number(ipv4[1]), Number(ipv4[2]));
  }
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return true;
  }
  return false;
}

function isSafePublicUrlObj(url: URL): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (isPrivateOrBlockedHost(url.hostname)) return false;
  return true;
}

function parseSafePublicUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    return isSafePublicUrlObj(url) ? url : null;
  } catch {
    return null;
  }
}

function isSafeInlineMediaMime(contentType: string): boolean {
  const mime = contentType.split(";")[0].trim().toLowerCase();
  if (!mime) return false;
  if (mime.startsWith("video/") || mime.startsWith("audio/")) return true;
  if (
    mime === "image/jpeg" ||
    mime === "image/jpg" ||
    mime === "image/png" ||
    mime === "image/webp" ||
    mime === "image/gif" ||
    mime === "image/avif"
  ) {
    return true;
  }
  return (
    mime === "application/vnd.apple.mpegurl" ||
    mime === "application/x-mpegurl" ||
    mime === "application/dash+xml" ||
    mime === "application/octet-stream" ||
    mime === "binary/octet-stream" ||
    mime === "text/vtt"
  );
}

function buildProxyUrl(proxyOrigin: string, targetUrl: string, referer?: string): string {
  const params = new URLSearchParams({ url: targetUrl });
  if (referer) params.set("referer", referer);
  return `${proxyOrigin}/api/proxy?${params.toString()}`;
}

function rewriteM3u8Playlist(
  text: string,
  playlistUrl: URL,
  proxyOrigin: string,
  referer?: string
): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/gi, (_, rawUri: string) => {
          try {
            const absUrl = new URL(rawUri, playlistUrl);
            if (!isSafePublicUrlObj(absUrl)) return `URI="${rawUri}"`;
            return `URI="${buildProxyUrl(proxyOrigin, absUrl.toString(), referer)}"`;
          } catch {
            return `URI="${rawUri}"`;
          }
        });
      }
      try {
        const absUrl = new URL(trimmed, playlistUrl);
        if (!isSafePublicUrlObj(absUrl)) return line;
        return buildProxyUrl(proxyOrigin, absUrl.toString(), referer);
      } catch {
        return line;
      }
    })
    .join("\n");
}

function sanitizeDownloadFilename(raw: string): string {
  const clean = raw.replace(/[\\/:*?"<>|\r\n]+/g, "_").trim() || "video.mp4";
  return encodeURIComponent(clean).replace(/['()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function fetchFollowingSafeRedirects(
  initialUrl: URL,
  method: string,
  headers: Headers,
  requestSignal?: AbortSignal
): Promise<{ response: Response; finalUrl: URL; releaseAbort: () => void }> {
  let currentUrl = initialUrl;
  const deadline = Date.now() + UPSTREAM_TIMEOUT_MS;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0 || requestSignal?.aborted) {
      throw new Error("UPSTREAM_TIMEOUT");
    }

    const controller = new AbortController();
    const onReqAbort = () => controller.abort();
    if (requestSignal) {
      requestSignal.addEventListener("abort", onReqAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), remainingMs);
    const releaseAbort = () => {
      clearTimeout(timer);
      if (requestSignal) {
        requestSignal.removeEventListener("abort", onReqAbort);
      }
    };

    let res: Response;
    try {
      res = await fetch(currentUrl.toString(), {
        method,
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (err) {
      releaseAbort();
      throw err;
    }

    if (res.status >= 300 && res.status < 400) {
      releaseAbort();
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location || hop === MAX_REDIRECT_HOPS) {
        throw new Error("TOO_MANY_REDIRECTS");
      }
      let nextUrl: URL | null = null;
      try {
        nextUrl = parseSafePublicUrl(new URL(location, currentUrl).toString());
      } catch {
        nextUrl = null;
      }
      if (!nextUrl) {
        throw new Error("BLOCKED_REDIRECT");
      }
      currentUrl = nextUrl;
      continue;
    }

    return { response: res, finalUrl: currentUrl, releaseAbort };
  }

  throw new Error("TOO_MANY_REDIRECTS");
}

async function readTextWithLimit(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parts: string[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          parts.push(decoder.decode(value.subarray(0, remaining), { stream: true }));
          total += remaining;
        }
        await reader.cancel().catch(() => undefined);
        break;
      }
      parts.push(decoder.decode(value, { stream: true }));
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const tail = decoder.decode();
  if (tail) parts.push(tail);
  return parts.join("");
}

export async function onRequest(context: { request: Request }): Promise<Response> {
  try {
    if (context.request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (context.request.method !== "GET" && context.request.method !== "HEAD") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { ...CORS_HEADERS, ...SECURITY_HEADERS },
      });
    }

    const reqUrl = new URL(context.request.url);
    const rawTarget = reqUrl.searchParams.get("url") ?? "";
    const targetUrl = parseSafePublicUrl(rawTarget);
    if (!targetUrl) {
      return new Response("Invalid or blocked target URL", {
        status: 400,
        headers: { ...CORS_HEADERS, ...SECURITY_HEADERS },
      });
    }

    const rawReferer = reqUrl.searchParams.get("referer") ?? "";
    const safeReferer = parseSafePublicUrl(rawReferer);
    const downloadMode = reqUrl.searchParams.get("dl") === "1";
    const filename = reqUrl.searchParams.get("filename") ?? "video.mp4";

    const upstreamHeaders = new Headers({
      "User-Agent": BROWSER_UA,
      Accept: "*/*",
    });
    if (safeReferer) {
      upstreamHeaders.set("Referer", `${safeReferer.origin}/`);
      upstreamHeaders.set("Origin", safeReferer.origin);
    }
    const rangeHeader = context.request.headers.get("Range");
    if (rangeHeader) {
      upstreamHeaders.set("Range", rangeHeader);
    }
    const ifNoneMatch = context.request.headers.get("If-None-Match");
    if (ifNoneMatch) {
      upstreamHeaders.set("If-None-Match", ifNoneMatch);
    }
    const ifModifiedSince = context.request.headers.get("If-Modified-Since");
    if (ifModifiedSince) {
      upstreamHeaders.set("If-Modified-Since", ifModifiedSince);
    }

    let upstreamRes: Response;
    let finalUrl: URL;
    let releaseAbort: () => void;
    try {
      const fetched = await fetchFollowingSafeRedirects(
        targetUrl,
        context.request.method,
        upstreamHeaders,
        context.request.signal
      );
      upstreamRes = fetched.response;
      finalUrl = fetched.finalUrl;
      releaseAbort = fetched.releaseAbort;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "unknown";
      if (msg === "BLOCKED_REDIRECT") {
        return new Response("Blocked redirect destination", {
          status: 403,
          headers: { ...CORS_HEADERS, ...SECURITY_HEADERS },
        });
      }
      return new Response(`Upstream fetch failed: ${msg}`, {
        status: 502,
        headers: { ...CORS_HEADERS, ...SECURITY_HEADERS },
      });
    }

    const rawContentType = upstreamRes.headers.get("content-type") ?? "application/octet-stream";
    const looksLikeM3u8 =
      /mpegurl/i.test(rawContentType) || /\.m3u8(?:$|[?#])/i.test(finalUrl.pathname);

    if (looksLikeM3u8 && upstreamRes.ok && context.request.method === "GET") {
      let playlistText: string;
      try {
        playlistText = await readTextWithLimit(upstreamRes, MAX_M3U8_BYTES);
      } finally {
        releaseAbort();
      }
      if (playlistText.includes("#EXTM3U")) {
        const rewritten = rewriteM3u8Playlist(
          playlistText,
          finalUrl,
          reqUrl.origin,
          safeReferer?.origin || targetUrl.origin
        );
        return new Response(rewritten, {
          status: 200,
          headers: {
            "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
            "Cache-Control": "no-store",
            ...CORS_HEADERS,
            ...SECURITY_HEADERS,
          },
        });
      }
      // Not an M3U8 playlist — never reflect arbitrary HTML/SVG inline on same origin
      const safeFallbackType = isSafeInlineMediaMime(rawContentType)
        ? rawContentType
        : "application/octet-stream";
      return new Response(playlistText, {
        status: upstreamRes.status,
        headers: {
          "Content-Type": safeFallbackType,
          "Content-Disposition": `attachment; filename="stream.bin"`,
          ...CORS_HEADERS,
          ...SECURITY_HEADERS,
        },
      });
    }

    // For streaming media passthrough, release the initial header timeout so large videos aren't cut off at 25s
    releaseAbort();

    const resHeaders = new Headers({ ...CORS_HEADERS, ...SECURITY_HEADERS });
    const safeMime = isSafeInlineMediaMime(rawContentType);
    resHeaders.set("Content-Type", safeMime ? rawContentType : "application/octet-stream");

    const copyHeaders = [
      "content-length",
      "content-range",
      "accept-ranges",
      "etag",
      "last-modified",
      "cache-control",
    ];
    for (const h of copyHeaders) {
      const val = upstreamRes.headers.get(h);
      if (val) resHeaders.set(h, val);
    }
    if (!resHeaders.has("Cache-Control") && safeMime && upstreamRes.ok) {
      resHeaders.set("Cache-Control", "public, max-age=300");
    }
    if (!resHeaders.has("Accept-Ranges")) {
      resHeaders.set("Accept-Ranges", "bytes");
    }
    if (downloadMode || !safeMime) {
      resHeaders.set(
        "Content-Disposition",
        `attachment; filename="video.mp4"; filename*=UTF-8''${sanitizeDownloadFilename(filename)}`
      );
    }

    if (context.request.method === "HEAD") {
      await upstreamRes.body?.cancel().catch(() => undefined);
      return new Response(null, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: resHeaders,
      });
    }

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: resHeaders,
    });
  } catch (err) {
    return new Response(
      `Proxy error: ${err instanceof Error ? err.message : "unknown"}`,
      { status: 500, headers: { ...CORS_HEADERS, ...SECURITY_HEADERS } }
    );
  }
}
