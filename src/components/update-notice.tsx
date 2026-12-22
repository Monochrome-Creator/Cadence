"use client";

import { useEffect, useReducer, useRef } from "react";
import { usePathname } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { useToastStore } from "@/store/use-toast";
import { usePrompt } from "@/lib/use-prompt";
import { initial, transition, updateBlocker, validBuild } from "@/lib/machines/update";
import { pendingTaskChanges, useProdStore } from "@/store/use-prod-store";

const current = process.env.NEXT_PUBLIC_CADENCE_BUILD;
const receipt = "cadence:app-update";
const interval = 15 * 60_000;

async function latest(signal: AbortSignal) {
  const response = await fetch("/version.json", {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal,
  });
  if (!response.ok) throw Error();
  const data = await response.json();
  if (!validBuild(data?.build)) throw Error();
  return data.build as string;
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

export function UpdateNotice() {
  const [state, dispatch] = useReducer(transition, initial);
  const path = usePathname();
  const request = useRef<AbortController | null>(null);
  const verifying = state.status === "verifying";
  const hidden = path === "/login" || path.startsWith("/auth") || path === "/reset";
  const showing = usePrompt("updateNotice", !hidden && (state.status === "available" || verifying));

  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !current || hidden) return;
    try {
      const target = sessionStorage.getItem(receipt);
      if (target) sessionStorage.removeItem(receipt);
      if (target === current) useToastStore.getState().showToast({ message: "Cadence updated." });
    } catch {
      // The optional receipt is unavailable if browser storage is restricted.
    }
    let last = 0;
    const check = async () => {
      if (document.hidden || !navigator.onLine || request.current || Date.now() - last < 10_000) return;
      last = Date.now();
      const controller = new AbortController();
      request.current = controller;
      const timeout = window.setTimeout(() => controller.abort(), 8000);
      try {
        const build = await latest(controller.signal);
        if (!controller.signal.aborted) dispatch({ type: "checked", current, build });
      } catch {
        // No interruption on a weak signal, captive portal or missing marker.
        last = 0;
      } finally {
        window.clearTimeout(timeout);
        if (request.current === controller) request.current = null;
      }
    };
    void check();
    const tick = window.setInterval(check, interval);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pageshow", check);
    window.addEventListener("online", check);
    return () => {
      request.current?.abort();
      request.current = null;
      dispatch({ type: "interrupted" });
      window.clearInterval(tick);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("online", check);
    };
  }, [hidden]);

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
      const build = await latest(controller.signal);
      if (controller.signal.aborted || request.current !== controller) return;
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
      if (request.current === controller)
        dispatch({ type: "blocked", message: "Couldn’t reach Cadence. Try again when online." });
    } finally {
      window.clearTimeout(timeout);
      if (request.current === controller) request.current = null;
    }
  }

  if (!showing || (state.status !== "available" && !verifying)) return null;
  return (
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
  );
}
