import { useCallback } from "react";
import { useSearchParams } from "react-router";

/**
 * One query-string parameter as state: filters, tabs and the selected item live in the URL so a view can be
 * shared and survives a reload. Empty and default values are removed from the URL. Updates replace the history
 * entry unless `push` is set.
 */
export function useUrlParam(key: string, fallback = ""): [string, (value: string | null, options?: { push?: boolean }) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(key) ?? fallback;
  const set = useCallback(
    (next: string | null, options?: { push?: boolean }) => {
      setParams(
        (prev) => {
          const copy = new URLSearchParams(prev);
          if (next === null || next === "" || next === fallback) copy.delete(key);
          else copy.set(key, next);
          return copy;
        },
        { replace: !options?.push },
      );
    },
    [key, fallback, setParams],
  );
  return [value, set];
}

/** Several parameters at once, each with a default. */
export function useUrlParams<K extends string>(defaults: Record<K, string>): [Record<K, string>, (patch: Partial<Record<K, string | null>>) => void] {
  const [params, setParams] = useSearchParams();
  const values = {} as Record<K, string>;
  for (const key of Object.keys(defaults) as K[]) values[key] = params.get(key) ?? defaults[key];
  const defaultsKey = JSON.stringify(defaults);
  const set = useCallback(
    (patch: Partial<Record<K, string | null>>) => {
      const base = JSON.parse(defaultsKey) as Record<K, string>;
      setParams(
        (prev) => {
          const copy = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch) as [K, string | null | undefined][]) {
            if (v === null || v === undefined || v === "" || v === base[k]) copy.delete(k);
            else copy.set(k, v);
          }
          return copy;
        },
        { replace: true },
      );
    },
    [setParams, defaultsKey],
  );
  return [values, set];
}
