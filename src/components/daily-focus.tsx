"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { format } from "date-fns";
import { VersionCheck } from "@/components/version-check";
import { Pause, Play } from "lucide-react";
import { dailyFocus, pendingChanges, readerLabel } from "@/lib/daily-focus";
import { secondsLeft, TIMER_DURATIONS } from "@/lib/machines/timer";
import { IS_DEMO, useProdStore, type Task } from "@/store/use-prod-store";
import { withTimeout } from "@/store/cloud-sync";
import { getSupabaseClient } from "@/utils/supabase/client";

function ReaderStatus({ now }: { now: number }) {
  const [status, setStatus] = useState<{ data: unknown; errorCode?: string }>();
  useEffect(() => {
    let serial = 0;
    const check = async () => {
      const request = ++serial;
      try {
        const client = getSupabaseClient();
        if (!client) throw new Error("Cloud unavailable");
        const { data, error } = await withTimeout(client.rpc("astra_reader_status"), "Check reader");
        if (request === serial) setStatus(error ? { data: null, errorCode: error.code } : { data });
      } catch {
        if (request === serial) setStatus({ data: null });
      }
    };
    void check();
    window.addEventListener("focus", check);
    return () => {
      serial++;
      window.removeEventListener("focus", check);
    };
  }, []);
  return <>{status === undefined ? "Checking…" : readerLabel(status.data, now, status.errorCode)}</>;
}

const syncText = {
  disabled: "Local only", signedOut: "Signed out", connecting: "Syncing…",
  synced: "Connected", needsReview: "Review edits", offline: "Offline", error: "Sync failed",
};

function SyncDetails({ now }: { now: Date }) {
  const sync = useProdStore((state) => state.sync.status);
  const last = useProdStore((state) => state.lastSyncAt);
  const pending = useProdStore((state) => pendingChanges(
    state.unsyncedTaskIds, state.unsyncedDeletedIds, state.unsyncedDeletedSubtaskIds
  ));
  if (IS_DEMO || sync === "disabled" || sync === "signedOut") {
    return <p className="mt-4 text-sm text-[var(--c-dim)]">{IS_DEMO ? "Demo" : syncText[sync]} · Cloud and Astra unavailable</p>;
  }
  return (
    <dl className="mt-5 grid gap-3 border-t border-[var(--c-line)] pt-4 text-sm sm:grid-cols-3">
      <div><dt className="text-[var(--c-dim)]">Last successful sync</dt>
        <dd>{last ? format(last, "d MMM, h:mm a") : "None this session"}</dd></div>
      <div><dt className="text-[var(--c-dim)]">Pending task changes</dt>
        <dd>{pending} · {syncText[sync]}</dd></div>
      <div>
        <dt><Link href="/settings/astra" className="text-[var(--c-accent)] underline underline-offset-4">Astra’s last read</Link></dt>
        <dd>{sync === "synced" ? <ReaderStatus now={now.getTime()} /> : "Unavailable"}</dd>
      </div>
    </dl>
  );
}

function FocusControl({ next }: { next: Task | null }) {
  const timer = useProdStore((state) => state.timer);
  const active = useProdStore((state) => state.tasks.find((task) => task.id === state.activeTaskId));
  const seconds = useProdStore((state) => secondsLeft(state.timer, state.timerNow));
  const running = timer.status === "running";
  const newSession = timer.status === "idle" && timer.mode === "focus";
  const target = newSession ? next : active;
  const label = timer.mode === "focus" ? target?.title ?? "Open focus session"
    : timer.mode === "shortBreak" ? "Short break" : "Long break";
  const readout = String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
  function toggle() {
    const state = useProdStore.getState();
    if (state.timer !== timer) return;
    if (running) return state.pauseTimer();
    if (newSession) {
      // A completion or pull may have changed the picked task since render.
      if (!next || !state.tasks.some((task) => task.id === next.id && task.isToday &&
          task.status !== "Done" && task.status !== "Inbox")) return;
      state.setActiveTask(next.id);
    }
    state.startTimer();
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-[var(--c-beige-2)] p-4">
      {newSession && !next ? (
        <Link className="py-2 font-semibold text-[var(--c-accent)] underline underline-offset-4" href="/board">
          Pick a task with “Send to Today”
        </Link>
      ) : (
        <>
          <div className="min-w-0 flex-1 basis-40">
            <p className="text-xs font-semibold tracking-wider text-[var(--c-dim)] uppercase">
              {newSession ? "Up next" : running ? "In progress" : timer.status === "paused" ? "Paused" : "Take a break"}
            </p>
            <p className="mt-1 text-base font-semibold wrap-anywhere">{label}</p>
          </div>
          <button type="button" onClick={toggle}
            className="inline-flex min-h-11 items-center gap-2 rounded-full bg-[#914b3c] px-5 py-2 text-sm font-semibold text-white hover:bg-[#793c2e]">
            {running ? <Pause aria-hidden className="size-4" /> : <Play aria-hidden className="size-4" />}
            {running ? "Pause" : timer.status === "paused" ? "Resume" : "Start"}
            <span className="tabular-nums">{timer.status === "idle" ? seconds / 60 + " min" : readout}</span>
          </button>
        </>
      )}
    </div>
  );
}

export default function DailyFocus({ tasks, now, sessions, showDone }: {
  tasks: Task[]; now: Date; sessions: number; showDone: () => void;
}) {
  const active = useProdStore((state) => state.activeTaskId);
  const plan = dailyFocus(tasks, active, format(now, "yyyy-MM-dd"));
  const groups = [
    { label: "Done", count: plan.done, color: "#56815a", anchor: "#focus-done" },
    { label: "Daytime", count: plan.daytime, color: "#bf7543", anchor: "#focus-day" },
    { label: "Evening", count: plan.evening, color: "#73648f", anchor: "#focus-evening" },
  ];
  return (
    <section aria-label="Daily plan" className="rounded-3xl border border-[var(--c-line)] bg-[var(--c-panel)] p-5 text-[var(--c-ink-2)] md:p-6">
      <div className="grid items-center gap-5 lg:grid-cols-2 lg:gap-8">
        <div>
          <h2 className="font-heading text-2xl font-semibold">
            {plan.count ? plan.done + " of " + plan.count + " tasks done" : "Choose today’s focus"}
          </h2>
          <p className="mt-1 text-sm wrap-anywhere">
            {plan.firstDue ? plan.dueText + " · " + plan.firstDue.title : !plan.count
              ? "You choose which tasks appear here." : plan.done === plan.count
                ? "All picked tasks are done." : "No deadline on the remaining tasks."}
          </p>
          {plan.count > 0 && <>
            <div aria-hidden className="mt-4 flex h-3 overflow-hidden rounded-full">
              {groups.filter((g) => g.count).map((g) => (
                <div key={g.label} style={{ flex: g.count, backgroundColor: g.color }} />
              ))}
            </div>
            <div className="flex flex-wrap gap-x-4 text-sm">
              {groups.map((g) => (
                <a key={g.label} href={g.count ? g.anchor : undefined}
                  onClick={g.count && g.label === "Done" ? showDone : undefined}
                  className="inline-flex min-h-11 items-center gap-2 hover:underline">
                  <span aria-hidden className="size-2.5 rounded-full" style={{ backgroundColor: g.color }} />
                  {g.label} {g.count}
                </a>
              ))}
            </div>
          </>}
        </div>
        <div>
          <FocusControl next={plan.next} />
          {sessions > 0 && <p className="mt-2 text-sm text-[var(--c-dim)]">
            {sessions} focus {sessions === 1 ? "session" : "sessions"} today · Estimated {sessions * TIMER_DURATIONS.focus / 60} min
          </p>}
        </div>
      </div>
      <SyncDetails now={now} />
      <VersionCheck />
    </section>
  );
}
