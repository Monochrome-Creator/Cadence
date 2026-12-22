"use client";

import { createContext, useContext } from "react";
import { RefreshCw } from "lucide-react";
import { resultText, shortBuild, type State } from "@/lib/machines/version-check";
import type { State as Notice } from "@/lib/machines/update";

export const installed = {
  version: process.env.NEXT_PUBLIC_CADENCE_VERSION!,
  build: process.env.NEXT_PUBLIC_CADENCE_BUILD!,
};

export const VersionContext = createContext<{
  result: State;
  notice: Notice["status"];
  check: () => void;
} | null>(null);

export function VersionCheck() {
  const updates = useContext(VersionContext);
  if (!updates) return null;
  const { result, notice, check } = updates;
  const pending = result.status === "checking";
  const message = resultText(result, installed, notice);
  return (
    <div
      data-state={result.status}
      data-version={installed.version}
      className="border-t border-[var(--c-line)] py-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <p className="text-sm font-semibold text-[var(--c-ink-2)]">Cadence v{installed.version}</p>
        <p className="text-xs text-[var(--c-ink-3)]">Build {shortBuild(installed.build)}</p>
      </div>
      <button
        type="button"
        onClick={check}
        disabled={pending || notice === "verifying"}
        className="mt-3 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-[var(--c-beige-2)] px-3 text-sm font-semibold text-[var(--c-accent-strong)] hover:bg-[var(--c-beige)] disabled:opacity-60"
      >
        <RefreshCw
          aria-hidden
          className={"size-4 " + (pending ? "animate-spin motion-reduce:animate-none" : "")}
        />
        Check for updates
      </button>
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="mt-2 text-center text-[13px] leading-5 text-[var(--c-ink-3)] empty:hidden"
      >
        {message}
      </p>
    </div>
  );
}
