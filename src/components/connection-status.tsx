"use client";

import { useEffect, useRef, useState } from "react";
import { VersionCheck } from "@/components/version-check";
import { useSignOut } from "@/components/workspace-session";
import { LogOut, RefreshCw } from "lucide-react";

import type { SyncStatus } from "@/lib/machines/sync";
import { useProdStore } from "@/store/use-prod-store";

/**
 * Cloud-connection indicator pinned to the top-right corner.
 *   - Green  → synced with Supabase.
 *   - Amber  → connecting / syncing in the background (pulses), or offline
 *              changes waiting for a decision (steady).
 *   - Red    → offline.
 *   - Grey   → not signed in.
 *
 * Tapping the dot opens a small menu with two recovery actions:
 *   - Reconnect — force a fresh sync (refreshes an expired token and pulls the
 *     latest tasks). Enough whenever the session is still recoverable.
 *   - Sign out & re-link — when the refresh token is gone for good, the only
 *     real fix is to re-authenticate; this clears the dead session and routes
 *     to /login so a clean session replaces the wedged one.
 */
const STATUS_CONFIG = {
  synced: { dot: "bg-emerald-500", label: "Synced", pulse: false },
  connecting: { dot: "bg-amber-500", label: "Syncing…", pulse: true },
  offline: { dot: "bg-rose-500", label: "Offline", pulse: false },
  // Distinct from "offline": the device is online but the server rejected the
  // write (auth/RLS/schema). Orange so it reads as "attention" not "no network".
  error: { dot: "bg-orange-500", label: "Sync error", pulse: false },
  // Neither of these is a failure: nothing was lost. One is a decision waiting
  // for the user, the other is simply nobody signed in.
  needsReview: { dot: "bg-amber-500", label: "Review offline changes", pulse: false },
  signedOut: { dot: "bg-stone-400", label: "Sign in to sync", pulse: false },
  // Local-only install or demo mode: the data lives on this device.
  disabled: { dot: "bg-rose-500", label: "Offline", pulse: false },
} as const satisfies Record<SyncStatus, { dot: string; label: string; pulse: boolean }>;

/** States worth telling a screen reader about; "Syncing…" after every edit is not. */
const ANNOUNCED: readonly SyncStatus[] = ["offline", "error", "needsReview", "signedOut"];

export function ConnectionStatus() {
  const status = useProdStore((state) => state.sync.status);
  const lastSyncError = useProdStore((state) =>
    state.sync.status === "error" ? state.sync.message : null
  );
  const forceSync = useProdStore((state) => state.forceSync);
  const signOut = useSignOut();
  const owner = useProdStore((s) => s.accountId);
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);

  const { dot, label, pulse } = STATUS_CONFIG[status];

  // Close the menu on any click/tap outside it.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const reconnect = () => {
    setOpen(false);
    void forceSync();
  };

  if (!owner) return null;

  return (
    <div
      ref={containerRef}
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          setOpen(false);
          toggleRef.current?.focus();
        }
      }}
      data-state={status}
      className="fixed top-[calc(env(safe-area-inset-top)+0.5rem)] right-3 z-40 md:top-4 md:right-4"
    >
      <span className="sr-only" aria-live="polite">
        {ANNOUNCED.includes(status) ? label : ""}
      </span>
      <button
        type="button"
        ref={toggleRef}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Connection: ${label}. Open sync menu`}
        title={label}
        className="flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[var(--c-line)] bg-[var(--c-panel-soft)] px-2.5 py-1 text-xs font-medium text-[var(--c-ink-3)] shadow-sm backdrop-blur-sm transition-opacity hover:opacity-80 active:opacity-60"
      >
        <span className="relative flex size-2">
          {pulse && (
            <span
              className={`absolute inline-flex size-full animate-ping rounded-full ${dot} opacity-60`}
            />
          )}
          <span className={`relative inline-flex size-2 rounded-full ${dot}`} />
        </span>
        <span className="hidden sm:inline">{label}</span>
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 mt-2 max-h-[78dvh] w-[min(18rem,calc(100vw-1.5rem))] overflow-y-auto rounded-xl border border-[var(--c-line)] bg-[var(--c-panel)] p-1 shadow-[0_8px_30px_rgba(74,64,54,0.18)]"
        >
          <VersionCheck menu />
          {status === "error" && lastSyncError && (
            <p className="m-1 rounded-lg bg-orange-50 px-3 py-2 text-[11px] leading-snug break-words text-orange-900">
              {lastSyncError}
            </p>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={reconnect}
            className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium text-[var(--c-ink-3)] transition-colors hover:bg-[var(--c-beige)]"
          >
            <RefreshCw className="size-3.5 shrink-0 text-[var(--c-dim)]" />
            Reconnect
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => { setOpen(false); signOut(); }}
            className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium text-[#9b3b3b] transition-colors hover:bg-[#f6e0e0]"
          >
            <LogOut className="size-3.5 shrink-0" />
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
