"use client";

import { useCallback, useEffect, useReducer, useRef, type ReactNode } from "react";
import { VersionContext, installed } from "@/components/version-check";
import * as versionCheck from "@/lib/machines/version-check";
import { usePathname } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { useToastStore } from "@/store/use-toast";
import { usePrompt } from "@/lib/use-prompt";
import { initial, transition, updateBlocker, validBuild } from "@/lib/machines/update";
import { pendingTaskChanges, useProdStore } from "@/store/use-prod-store";

const current = installed.build;
const receipt = "cadence:app-update";
const interval = 15 * 60_000;

async function latest(signal: AbortSignal): Promise<versionCheck.Release> {
  const response = await fetch("/version.json", {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal,
  });
  if (!response.ok) throw Error();
  const data = await response.json();
  if (!validBuild(data?.build)) throw Error();
  // Older releases only publish a build ID.
  const version =
    typeof data.version === "string" && /^\d+\.\d+\.\d+$/.test(data.version) ? data.version : undefined;
  return { build: data.build, version };
}

// Only read the DOM on an explicit tap. Drafts can be folded or hidden in Quick Add.
function blocker() {
  const state = useProdStore.getState();
  const input = Array.from(document.querySelectorAll<HTMLInputElement>("[data-task-entry]")).find(
    (field) => field.value.trim(),
  );
  const draft = input
    ? input.closest('[aria-label="Quick add to inbox"]')
      ? "Quick Add draft"
      : input.placeholder.includes("micro-task")
        ? "micro-task draft"
        : "task draft"
    : document.querySelector<HTMLElement>("[data-cadence-draft]")?.dataset.cadenceDraft;
  return updateBlocker({
    draft,
    dialog: Array.from(document.querySelectorAll("dialog[open], [role=dialog]")).some(
      (el) => el.getClientRects().length > 0,
    ),
    timer: state.timer.status,
    syncing: state.sync.status === "connecting",
    pending: pendingTaskChanges(state),
  });
}

export function AppUpdates({ children }: { children: ReactNode }) {
  const [result, report] = useReducer(versionCheck.transition, versionCheck.initial);
  const last = useRef(0);
  const [state, dispatch] = useReducer(transition, initial);
  const path = usePathname();
  const request = useRef<AbortController | null>(null);
  const verifying = state.status === "verifying";
  const hidden = path === "/login" || path.startsWith("/auth") || path === "/reset";
  const showing = usePrompt("updateNotice", !hidden && (state.status === "available" || verifying));

  const check = useCallback(async (manual = false) => {
    if (
      !manual &&
      (document.hidden || !navigator.onLine || request.current || Date.now() - last.current < 10_000)
    )
      return;
    if (manual) {
      report({ type: "check" });
      request.current?.abort();
    }
    last.current = Date.now();
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    try {
      const release = await latest(controller.signal);
      if (request.current !== controller) return;
      report({ type: "received", release, at: Date.now() });
      dispatch({ type: "checked", current, build: release.build, manual });
    } catch {
      if (request.current !== controller) return;
      // Never present an old successful result as a fresh check.
      last.current = 0;
      report({ type: "failed" });
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) request.current = null;
    }
  }, []);

  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !current || hidden) return;
    try {
      const target = sessionStorage.getItem(receipt);
      if (target) sessionStorage.removeItem(receipt);
      if (target === current) useToastStore.getState().showToast({ message: "Cadence updated." });
    } catch {
      // The optional receipt is unavailable if browser storage is restricted.
    }
    const automatic = () => void check();
    automatic();
    const tick = window.setInterval(automatic, interval);
    document.addEventListener("visibilitychange", automatic);
    window.addEventListener("pageshow", automatic);
    window.addEventListener("online", automatic);
    return () => {
      request.current?.abort();
      request.current = null;
      last.current = 0;
      report({ type: "cancel" });
      dispatch({ type: "interrupted" });
      window.clearInterval(tick);
      document.removeEventListener("visibilitychange", automatic);
      window.removeEventListener("pageshow", automatic);
      window.removeEventListener("online", automatic);
    };
  }, [hidden, check]);

  async function update() {
    if (state.status !== "available" || !current) return;
    const before = blocker();
    if (before) return dispatch({ type: "blocked", message: before });
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    dispatch({ type: "verify" });
    try {
      const release = await latest(controller.signal);
      const { build } = release;
      if (controller.signal.aborted || request.current !== controller) return;
      report({ type: "received", release, at: Date.now() });
      if (build !== state.build) return dispatch({ type: "checked", current, build });
      const after = blocker();
      if (after || document.hidden || !navigator.onLine) {
        dispatch({ type: "blocked", message: after ?? "Return online and try again." });
        return;
      }
      try {
        sessionStorage.setItem(receipt, build);
      } catch {
        // The update works even when there is no room for a receipt.
      }
      // Stay on this exact page. Keep cookies, local drafts and the push worker intact.
      window.location.reload();
    } catch {
      if (request.current === controller) {
        report({ type: "failed" });
        dispatch({ type: "blocked", message: "Couldn’t reach Cadence. Try again when online." });
      }
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) request.current = null;
    }
  }

  return (
    <VersionContext.Provider value={{ result, notice: state.status, check: () => void check(true) }}>
      {children}
      {showing && (state.status === "available" || verifying) && (
        <aside
          data-prompt="updateNotice"
          data-state={state.status}
          aria-label="Cadence update"
          className="pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+5rem)] z-40 flex justify-center px-3 md:bottom-5"
        >
          <div className="pointer-events-auto w-full max-w-md rounded-2xl border border-[var(--c-line)] bg-[var(--c-panel)] p-3 text-[var(--c-ink-2)] shadow-lg">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span role="status" className="flex items-center gap-2 text-sm font-semibold">
                <RefreshCw aria-hidden className="size-4 text-[var(--c-accent)]" />
                Update available
              </span>
              <div className="ml-auto flex gap-1">
                <button
                  disabled={verifying}
                  onClick={() => dispatch({ type: "later" })}
                  className="min-h-11 rounded-xl px-3 text-sm"
                >
                  Later
                </button>
                <button
                  disabled={verifying}
                  onClick={update}
                  className="min-h-11 rounded-xl bg-[#914b3c] px-3 text-sm font-semibold text-white"
                >
                  {verifying ? "Checking…" : "Update now"}
                </button>
              </div>
            </div>
            {state.status === "available" && state.message && (
              <p role="status" className="mt-1 text-sm">
                {state.message}
              </p>
            )}
          </div>
        </aside>
      )}
    </VersionContext.Provider>
  );
}
