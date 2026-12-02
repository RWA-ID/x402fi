"use client";
import { useEffect } from "react";

/** Reports a listing stat to /api/track. Fire and forget: never blocks or fails the page. */
export function track(slug: string, event: "view" | "try"): void {
  try {
    const body = JSON.stringify({ slug, event });
    if (navigator.sendBeacon?.("/api/track", new Blob([body], { type: "application/json" }))) return;
    void fetch("/api/track", { method: "POST", body, headers: { "content-type": "application/json" }, keepalive: true }).catch(() => {});
  } catch {
    // Stats are best effort.
  }
}

/** Counts one view of a listing page, once per page load. */
export function TrackView({ slug }: { slug: string }) {
  useEffect(() => { track(slug, "view"); }, [slug]);
  return null;
}
