type VisibilityCallback = (isIntersecting: boolean) => void;

interface SharedObserverEntry {
  observer: IntersectionObserver;
  callbacks: WeakMap<Element, { cb: VisibilityCallback; once: boolean }>;
}

const observerPool = new Map<string, SharedObserverEntry>();

function getSharedObserver(rootMargin: string, threshold = 0.01): SharedObserverEntry | null {
  if (typeof window === "undefined" || typeof IntersectionObserver === "undefined") {
    return null;
  }
  const key = `${rootMargin}|${threshold}`;
  const existing = observerPool.get(key);
  if (existing) return existing;

  const callbacks = new WeakMap<Element, { cb: VisibilityCallback; once: boolean }>();
  let observer: IntersectionObserver;
  try {
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const meta = callbacks.get(entry.target);
          if (!meta) continue;
          if (meta.once) {
            if (entry.isIntersecting) {
              callbacks.delete(entry.target);
              observer.unobserve(entry.target);
              meta.cb(true);
            }
          } else {
            meta.cb(entry.isIntersecting);
          }
        }
      },
      { rootMargin, threshold }
    );
  } catch {
    return null;
  }

  const created = { observer, callbacks };
  observerPool.set(key, created);
  return created;
}

export function observeElementOnce(
  el: Element,
  onEnter: () => void,
  rootMargin = "320px 0px"
): () => void {
  const pool = getSharedObserver(rootMargin, 0.01);
  if (!pool) {
    onEnter();
    return () => {};
  }
  pool.callbacks.set(el, { cb: () => onEnter(), once: true });
  pool.observer.observe(el);
  return () => {
    pool.callbacks.delete(el);
    pool.observer.unobserve(el);
  };
}

export function observeElementVisibility(
  el: Element,
  onChange: VisibilityCallback,
  rootMargin = "0px",
  threshold = 0.01
): () => void {
  const pool = getSharedObserver(rootMargin, threshold);
  if (!pool) {
    onChange(true);
    return () => {};
  }
  pool.callbacks.set(el, { cb: onChange, once: false });
  pool.observer.observe(el);
  return () => {
    pool.callbacks.delete(el);
    pool.observer.unobserve(el);
  };
}
