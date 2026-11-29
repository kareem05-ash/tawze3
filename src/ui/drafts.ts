import { useCallback, useRef, useState } from 'react';

/**
 * In-memory drafts of forms that were started but not submitted.
 *
 * WHY: pages are rendered by the route switch in Shell.tsx and are unmounted on every route change, so plain useState inside a form
 * is lost when the user leaves and comes back. The drafts live in this module-level map instead, which outlives any component.
 *
 * Scope and limits (deliberate):
 *  - memory only: drafts survive navigation, tab switches and remounts while the app PROCESS lives. If Android kills the process or
 *    the user force-stops the app they are gone. Nothing is written to SQLite or any file, so a draft can never become a business
 *    record, appear in a report/total, or end up in a backup;
 *  - one entry per key, and every form builds its key from what it edits (kind + record id / party id ...), so drafts cannot overwrite
 *    each other;
 *  - cleared after a successful save, and by an explicit cancel / discard.
 *  - never used for secrets (the backup passphrase and the PIN are NOT drafts).
 */
const store = new Map<string, unknown>();

export const drafts = {
  has: (key: string) => store.has(key),
  get: <T,>(key: string) => store.get(key) as T | undefined,
  set: (key: string, value: unknown) => { store.set(key, value); },
  clear: (key: string) => { store.delete(key); },
  clearAll: () => store.clear(),
  keys: () => [...store.keys()],
};

export interface DraftApi<T> {
  value: T;
  /** True when this key has an unsubmitted draft (restored or edited). */
  hasDraft: boolean;
  /** True when the draft already existed when the form mounted (i.e. it was restored, not started now). */
  restored: boolean;
  /** User edit: merges and stores the draft synchronously (no effect lag: leaving right after typing still keeps the value). */
  update(patch: Partial<T> | ((cur: T) => Partial<T>)): void;
  /** Loads values that come from the database (edit forms). Shown, but NOT stored as a draft until the user changes something. */
  seed(patch: Partial<T>): void;
  /** Forget the draft (after a successful save or an explicit cancel). Does not touch what is on screen. */
  clear(): void;
  /** Forget the draft AND return the form to its initial values. */
  reset(): void;
}

export function useDraft<T extends object>(key: string, initial: () => T): DraftApi<T> {
  const cell = useRef<{ key: string; value: T; restored: boolean } | null>(null);
  if (cell.current === null || cell.current.key !== key) {
    const saved = store.get(key) as T | undefined;
    cell.current = { key, value: saved ?? initial(), restored: saved !== undefined };
  }
  const [, render] = useState(0);
  const initialRef = useRef(initial); initialRef.current = initial;
  const update = useCallback((patch: Partial<T> | ((cur: T) => Partial<T>)) => {
    const c = cell.current!; c.value = { ...c.value, ...(typeof patch === 'function' ? patch(c.value) : patch) };
    store.set(c.key, c.value); render(n => n + 1);
  }, []);
  const seed = useCallback((patch: Partial<T>) => { const c = cell.current!; c.value = { ...c.value, ...patch }; render(n => n + 1); }, []);
  const clear = useCallback(() => { store.delete(cell.current!.key); }, []);
  const reset = useCallback(() => { const c = cell.current!; store.delete(c.key); c.value = initialRef.current(); render(n => n + 1); }, []);
  return { value: cell.current.value, hasDraft: store.has(key), restored: cell.current.restored, update, seed, clear, reset };
}
