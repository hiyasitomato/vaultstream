"use client";

import React from "react";

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string;
  copied: boolean;
}

const CHUNK_RELOAD_KEY = "vaultstream_chunk_reload_v1";

function isChunkLoadLikeError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? `${err.name}: ${err.message}`
      : typeof err === "string"
        ? err
        : "";
  return /ChunkLoadError|Loading chunk|Importing a module script failed|Failed to fetch dynamically imported module|CSS_CHUNK_LOAD_FAILED/i.test(
    msg
  );
}

async function purgeCachesAndReload(): Promise<void> {
  try {
    if ("caches" in window) {
      const keys = await window.caches.keys();
      await Promise.all(keys.map((k) => window.caches.delete(k)));
    }
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  } catch {
    // Ignore cleanup errors
  }
  window.location.reload();
}

export default class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null, componentStack: "", copied: false };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    if (typeof window === "undefined") return;
    const compStack = typeof info?.componentStack === "string" ? info.componentStack.trim() : "";
    if (compStack) {
      this.setState({ componentStack: compStack });
    }
    if (isChunkLoadLikeError(error)) {
      try {
        const lastReload = Number(window.sessionStorage.getItem(CHUNK_RELOAD_KEY) || "0");
        if (Date.now() - lastReload > 15_000) {
          window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
          void purgeCachesAndReload();
        }
      } catch {
        // Ignore
      }
    }
  }

  componentDidMount(): void {
    window.addEventListener("error", this.handleGlobalError);
    window.addEventListener("unhandledrejection", this.handleGlobalRejection);
  }

  componentWillUnmount(): void {
    window.removeEventListener("error", this.handleGlobalError);
    window.removeEventListener("unhandledrejection", this.handleGlobalRejection);
  }

  private handleGlobalError = (ev: ErrorEvent) => {
    if (isChunkLoadLikeError(ev.error || ev.message)) {
      try {
        const lastReload = Number(window.sessionStorage.getItem(CHUNK_RELOAD_KEY) || "0");
        if (Date.now() - lastReload > 15_000) {
          window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
          void purgeCachesAndReload();
        }
      } catch {
        // Ignore
      }
    }
  };

  private handleGlobalRejection = (ev: PromiseRejectionEvent) => {
    if (isChunkLoadLikeError(ev.reason)) {
      try {
        const lastReload = Number(window.sessionStorage.getItem(CHUNK_RELOAD_KEY) || "0");
        if (Date.now() - lastReload > 15_000) {
          window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
          void purgeCachesAndReload();
        }
      } catch {
        // Ignore
      }
    }
  };

  private formatDiagnostics(): string {
    const err = this.state.error;
    if (!err) return "";
    const header = `${err.name}: ${err.message}`;
    const rawStack = typeof err.stack === "string" ? err.stack.trim() : "";
    const stackLines = rawStack
      ? rawStack
          .split("\n")
          .slice(0, 14)
          .join("\n")
      : "";
    const compLines = this.state.componentStack
      ? this.state.componentStack
          .split("\n")
          .slice(0, 10)
          .join("\n")
      : "";
    const parts = [header];
    if (stackLines && stackLines !== header) {
      parts.push(`--- Stack ---\n${stackLines}`);
    }
    if (compLines) {
      parts.push(`--- Component ---\n${compLines}`);
    }
    return parts.join("\n\n");
  }

  private handleCopyDiagnostics = async () => {
    const text = this.formatDiagnostics();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      this.setState({ copied: true });
      setTimeout(() => this.setState({ copied: false }), 2000);
    } catch {
      // Ignore clipboard failures
    }
  };

  render() {
    if (this.state.error) {
      const details = this.formatDiagnostics();
      return (
        <div className="flex min-h-screen flex-col items-center justify-center bg-[#0b0b0e] p-6 text-zinc-100">
          <div className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-950 p-6 shadow-2xl">
            <h1 className="text-base font-bold text-white">
              ページの読み込み中にエラーが発生しました
            </h1>
            <p className="mt-2 text-xs leading-relaxed text-zinc-400">
              更新直後の古いキャッシュが残っている可能性があります。下のボタンでキャッシュを整理して再読み込みしてください。
            </p>
            <pre className="mt-3 max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-zinc-800 bg-black/60 p-2.5 font-mono text-[10px] leading-relaxed text-rose-300">
              {details}
            </pre>
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void purgeCachesAndReload()}
                className="flex-1 rounded-xl bg-rose-600 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-rose-500"
              >
                キャッシュを更新して再読み込み
              </button>
              <button
                type="button"
                onClick={() => void this.handleCopyDiagnostics()}
                className="rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2.5 text-xs font-semibold text-zinc-200 transition hover:bg-zinc-800"
              >
                {this.state.copied ? "コピー済み" : "詳細をコピー"}
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2.5 text-xs font-semibold text-zinc-200 transition hover:bg-zinc-800"
              >
                再読み込み
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
