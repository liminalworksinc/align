"use client";
import { useSearchParams } from "next/navigation";
import { useCallback } from "react";

/** A page's choices, in the address: a link, Back and a reload keep them. null takes one out. */
export function useAddress() {
  const params = useSearchParams();
  const set = useCallback((next: Record<string, string | null>) => {
    const u = new URL(window.location.href);
    for (const [k, v] of Object.entries(next)) if (v) u.searchParams.set(k, v);
    else u.searchParams.delete(k);
    window.history.replaceState(null, "", u);
  }, []);
  return [params, set] as const;
}
