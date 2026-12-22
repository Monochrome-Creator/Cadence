"use client";

import { createContext, useContext, useReducer, useRef, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import Link from "next/link";
import { bindWorkspace, IS_DEMO, pendingTaskChanges, useProdStore } from "@/store/use-prod-store";
import { getSupabaseClient, isSupabaseConfigured } from "@/utils/supabase/client";
import * as exit from "@/lib/machines/sign-out";
import { TaskDialog } from "@/components/task-decisions";

const SignOut = createContext<() => void>(() => {});
export const useSignOut = () => useContext(SignOut);

export function WorkspaceSession({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const owner = useProdStore((s) => s.accountId);
  const ready = useProdStore((s) => s.localReady);
  const signIn = pathname === "/login" || pathname.startsWith("/auth") || pathname === "/reset";
  if (isSupabaseConfigured && !owner && !signIn) {
    if (!ready)
      return (
        <p role="status" className="m-auto">
          Opening Cadence…
        </p>
      );
    if (!IS_DEMO)
      return (
        <section className="m-auto max-w-sm rounded-3xl bg-[var(--c-panel)] p-6">
          <h1 className="font-heading text-2xl">Sign in to open Cadence</h1>
          <p className="my-4 text-sm">
            Sign back in to the same account to recover any pending task changes on this device.
          </p>
          <Link
            className="inline-block rounded-xl bg-[#914b3c] px-5 py-3 text-white"
            prefetch={false}
            href={"/login?next=" + encodeURIComponent(pathname)}
          >
            Sign in
          </Link>
        </section>
      );
  }
  // Remount editors, timer widgets and dialogs on account changes.
  return <SessionActions key={owner ?? "local"}>{children}</SessionActions>;
}

function SessionActions({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(exit.transition, exit.initial);
  const pending = useProdStore(pendingTaskChanges);
  const owner = useProdStore((s) => s.accountId);
  const busy = useRef(false);
  const working = state.status === "leaving" || state.status === "syncing";
  async function accept() {
    if (busy.current || !owner) return;
    const read = useProdStore.getState;
    const dirty = pendingTaskChanges(read());
    // Never reinterpret a tap on "Sync now" as consent to sign out.
    if (pending !== dirty || read().accountId !== owner) return;
    busy.current = true;
    dispatch({ type: "accept", pending: dirty });
    try {
      if (dirty) {
        await read().forceSync();
        dispatch({
          type:
            read().sync.status === "needsReview"
              ? "review"
              : pendingTaskChanges(read())
                ? "failed"
                : "synced",
        });
        return;
      }
      const client = getSupabaseClient();
      if (!client) throw Error();
      const key = useProdStore.persist.getOptions().name;
      if (!key || key !== "cadence-store:" + owner) throw Error();
      const cache = localStorage.getItem(key);
      const { error } = await client.auth.signOut({ scope: "local" });
      if (error) throw error;
      if (read().accountId && read().accountId !== owner) return;
      bindWorkspace(null);
      // Keep edits made during sign-out or in another tab recoverable by their owner.
      if (cache && localStorage.getItem(key) === cache) {
        const snapshot = JSON.parse(cache);
        if (!pendingTaskChanges({ ...snapshot.state, sync: { status: "signedOut" } })) {
          // Streak history lives only on this device. Keep it owner-scoped.
          localStorage.setItem(
            key,
            JSON.stringify({ version: 1, state: { history: snapshot.state.history } }),
          );
        }
      }
      window.location.replace("/login");
    } catch {
      dispatch({ type: "failed" });
    } finally {
      busy.current = false;
    }
  }
  return (
    <SignOut.Provider value={() => dispatch({ type: "request" })}>
      {children}
      {owner && state.status !== "idle" && (
        <TaskDialog
          prompt="signOut"
          title={pending ? "Save changes first" : "Sign out of Cadence?"}
          onCancel={() => {
            if (!working) dispatch({ type: "cancel" });
          }}
        >
          <div data-state={state.status}>
            <p className="my-4 text-sm">
              {pending
                ? "You have task changes on this device. Sync them before signing out, or cancel to keep working."
                : "This signs you out on this device. Finish any unsaved typing before leaving."}
            </p>
            {state.status === "failed" && (
              <p role="alert" className="my-3 text-sm text-[var(--c-accent)]">
                Couldn’t finish. Your local changes are still here. Reconnect and try again.
              </p>
            )}
            <div className="flex gap-2">
              <button
                disabled={working}
                className="min-h-11 flex-1 rounded-xl bg-[var(--c-beige)] px-3"
                onClick={() => dispatch({ type: "cancel" })}
              >
                Cancel
              </button>
              <button
                disabled={working}
                className="min-h-11 flex-1 rounded-xl bg-[#914b3c] px-3 text-white"
                onClick={accept}
              >
                {working ? "Please wait…" : pending ? "Sync now" : "Sign out"}
              </button>
            </div>
          </div>
        </TaskDialog>
      )}
    </SignOut.Provider>
  );
}
