"use client";

import { useEffect } from "react";
import { unstable_isUnrecognizedActionError } from "next/navigation";

/** Don't reload again within this window: a second failure means it isn't a stale tab. */
const RELOAD_GUARD_MS = 60_000;
const GUARD_KEY = "stale-deploy-reload-at";

/**
 * Reloads the page once when a Server Action call fails because this tab was
 * loaded from an older deployment.
 *
 * Every deploy renames the Server Actions, so a tab left open across one keeps
 * calling actions the new server doesn't know. Next answers 404 ("Failed to find
 * Server Action") and the call throws. On the import page that silently froze the
 * job list: its realtime refetch threw on every event, so the list showed the
 * same files "in progress" until a manual refresh — 40 such 404s on 2026-12-12.
 *
 * Callers rarely catch these errors, so this listens for the unhandled rejection
 * instead of wrapping each call. A timestamp in sessionStorage stops a reload
 * loop if the reload doesn't fix it.
 */
export function StaleDeployReload() {
  useEffect(() => {
    function onRejection(event: PromiseRejectionEvent) {
      if (!unstable_isUnrecognizedActionError(event.reason)) return;
      const last = Number(sessionStorage.getItem(GUARD_KEY) ?? 0);
      if (Date.now() - last < RELOAD_GUARD_MS) return;
      sessionStorage.setItem(GUARD_KEY, String(Date.now()));
      event.preventDefault();
      window.location.reload();
    }
    window.addEventListener("unhandledrejection", onRejection);
    return () => window.removeEventListener("unhandledrejection", onRejection);
  }, []);
  return null;
}
