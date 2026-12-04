"use client";

import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

const never = () => () => {};

/** False on the server and while the page hydrates, true afterwards. */
export function useIsMounted(): boolean {
  return useSyncExternalStore(never, () => true, () => false);
}

/** State that is worked out again whenever `source` changes (a fresh prop from
 * the server). It updates during the render, so the old value never shows. */
export function useStateFrom<S, T>(source: S, derive: (source: S, previous?: T) => T) {
  const [value, setValue] = useState<T>(() => derive(source));
  const [seen, setSeen] = useState(() => source);
  if (!Object.is(seen, source)) {
    setSeen(() => source);
    setValue((previous) => derive(source, previous));
  }
  return [value, setValue] as const;
}

/** Asks the server about `key` after a short pause; a reply for an older key is
 * dropped. `fresh` is the reply for the current key, or null while it is on its
 * way. `latest` is the newest reply for the same `scope`, to keep on screen in
 * the meantime. A null key asks nothing. */
export function useDebouncedAnswer<T>(key: string | null, ask: () => Promise<T>, delayMs: number, scope: unknown = null) {
  const [held, setHeld] = useState<{ key: string; scope: unknown; value: T } | null>(null);
  const send = useEffectEvent(ask);
  useEffect(() => {
    if (key === null) return;
    let wanted = true;
    const wait = setTimeout(async () => {
      const value = await send();
      if (wanted) setHeld({ key, scope, value });
    }, delayMs);
    return () => {
      wanted = false;
      clearTimeout(wait);
    };
  }, [key, scope, delayMs]);
  const usable = key !== null && held !== null && Object.is(held.scope, scope) ? held : null;
  return { fresh: usable?.key === key ? usable.value : null, latest: usable?.value ?? null };
}
