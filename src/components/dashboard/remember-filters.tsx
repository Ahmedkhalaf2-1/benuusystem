"use client";

import { useEffect } from "react";
import { DASHBOARD_PREFS_COOKIE } from "@/lib/dashboard/range";

/**
 * Remembers the dashboard filters the viewer last chose, so the next visit
 * opens on the same department and period. Only the query string is stored
 * (no data); the server re-validates every value against the viewer's access.
 */
export function RememberDashboardFilters({ query }: { query: string }) {
  useEffect(() => {
    try {
      document.cookie = `${DASHBOARD_PREFS_COOKIE}=${encodeURIComponent(query)}; path=/; max-age=${60 * 60 * 24 * 90}; samesite=lax`;
    } catch {
      // Cookies blocked: the dashboard still works, it just opens on the defaults.
    }
  }, [query]);
  return null;
}
