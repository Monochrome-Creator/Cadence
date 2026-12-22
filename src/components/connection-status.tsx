"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { LogOut, RefreshCw, Settings, X } from "lucide-react";
import { SyncDetails } from "@/components/sync-details";
import { VersionCheck } from "@/components/version-check";
import { useSignOut } from "@/components/workspace-session";
import type { SyncStatus } from "@/lib/machines/sync";
import { IS_DEMO, useProdStore } from "@/store/use-prod-store";

const STATUS_CONFIG = {
  synced: { dot: "bg-emerald-500", label: "Synced" },
  connecting: { dot: "bg-amber-500 motion-safe:animate-pulse", label: "Syncing…" },
  offline: { dot: "bg-rose-500", label: "Offline" },
  error: { dot: "bg-orange-500", label: "Sync error" },
  needsReview: { dot: "bg-amber-500", label: "Review offline changes" },
  signedOut: { dot: "bg-stone-400", label: "Sign in to sync" },
  disabled: { dot: "bg-stone-400", label: "Local only" },
} as const satisfies Record<SyncStatus, { dot: string; label: string }>;

const ANNOUNCED: readonly SyncStatus[] = ["offline", "error", "needsReview", "signedOut"];

export function ConnectionStatus() {
  const path = usePathname();
  const status = useProdStore((s) => s.sync.status);
  const owner = useProdStore((s) => s.accountId);
  const ready = useProdStore((s) => s.localReady);
  const lastSyncError = useProdStore((s) => (s.sync.status === "error" ? s.sync.message : null));
  const forceSync = useProdStore((s) => s.forceSync);
  const signOut = useSignOut();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);

  if (!ready || path === "/login" || path.startsWith("/auth") || path === "/reset") return null;

  const { dot, label } = STATUS_CONFIG[status];
  const Icon = open ? X : Settings;
  const action = open ? "Close settings" : "Settings";
  const cloud = !!owner && !IS_DEMO;
  const warning = cloud && ANNOUNCED.includes(status);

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
      className={
        "fixed right-3 z-40 md:right-4 dark:[--c-accent-strong:#f0ac98] " +
        (IS_DEMO
          ? "top-[calc(env(safe-area-inset-top)+2.5rem)]"
          : "top-[calc(env(safe-area-inset-top)+0.5rem)] md:top-2")
      }
    >
      <span className="sr-only" aria-live="polite">
        {warning ? label : ""}
      </span>
      <button
        type="button"
        ref={toggleRef}
        onClick={() => setOpen((v) => !v)}
        aria-controls={open ? "cadence-settings" : undefined}
        aria-expanded={open}
        aria-label={cloud ? action + ". Connection: " + label : action}
        title={action}
        className="relative ml-auto flex size-11 md:size-9 items-center justify-center rounded-full border border-[var(--c-line)] bg-[var(--c-panel)] text-[var(--c-ink-3)] shadow-sm hover:bg-[var(--c-beige-2)]"
      >
        <Icon aria-hidden className="size-5" />
        {cloud && !open && (
          <span
            aria-hidden
            className={
              "absolute right-0.5 top-0.5 rounded-full ring-2 ring-[var(--c-panel)] " +
              (warning ? "size-3 " : "size-2 ") +
              dot
            }
          />
        )}
      </button>

      {open && (
        <section
          id="cadence-settings"
          aria-label="Settings"
          className="absolute right-0 mt-2 max-h-[calc(100dvh-env(safe-area-inset-top)-env(safe-area-inset-bottom)-7rem)] w-[min(22rem,calc(100vw-1.5rem))] overflow-y-auto overscroll-contain rounded-3xl border border-[var(--c-line)] bg-[var(--c-panel)] px-4 min-[360px]:px-5 text-[var(--c-ink-2)] shadow-[0_12px_40px_rgba(74,64,54,0.18)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pt-4 pb-2">
            <h2 className="font-heading text-2xl font-semibold">Settings</h2>
            <span className="inline-flex items-center gap-2 text-sm text-[var(--c-ink-3)]">
              <span aria-hidden className={"size-2 rounded-full " + dot} />
              {IS_DEMO ? "Demo" : label}
            </span>
          </div>
          {cloud && <SyncDetails onNavigate={() => setOpen(false)} />}
          {cloud && lastSyncError && (
            <p
              role="alert"
              className="mb-3 rounded-xl bg-[var(--c-beige-2)] p-3 text-sm break-words text-[var(--c-accent-strong)]"
            >
              {lastSyncError}
            </p>
          )}
          <VersionCheck />
          {cloud && (
            <div className="flex flex-wrap items-center justify-between border-t border-[var(--c-line)] py-2">
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  void forceSync();
                }}
                className="inline-flex min-h-11 items-center gap-2 rounded-xl px-2 text-sm font-medium hover:bg-[var(--c-beige-2)]"
              >
                <RefreshCw aria-hidden className="size-4" />
                Reconnect
              </button>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  signOut();
                }}
                className="inline-flex min-h-11 items-center gap-2 rounded-xl px-2 text-sm font-medium text-[var(--c-accent-strong)] hover:bg-[var(--c-beige-2)]"
              >
                <LogOut aria-hidden className="size-4" />
                Sign out
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
