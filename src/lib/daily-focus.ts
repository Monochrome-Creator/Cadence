import { format, isValid, parseISO } from "date-fns";
import type { SyncEvent, SyncState } from "./machines/sync";
import type { Task } from "@/store/use-prod-store";

type DailyTask = Pick<Task, "id" | "title" | "isToday" | "isEvening" | "deadline" | "status">;

// Deadlines are calendar dates. Do not invent a time of day or shift the date to UTC.
function dateKey(deadline: string): string | null {
  const key = /^\d{4}-\d{2}-\d{2}(?=$|T)/.exec(deadline)?.[0];
  return key && isValid(parseISO(key)) ? key : null;
}

export function dailyFocus<T extends DailyTask>(ranked: T[], activeId: string | null, today: string) {
  const picked = ranked.filter((task) => task.isToday && task.status !== "Inbox");
  const remaining = picked.filter((task) => task.status !== "Done");
  const done = picked.length - remaining.length;
  const evening = remaining.filter((task) => task.isEvening).length;
  // Keep dashboard priority order on ties. An explicit focus choice takes precedence.
  const due = remaining.flatMap((task) => {
    const date = dateKey(task.deadline);
    return date ? [{ task, date }] : [];
  }).sort((a, b) => a.date.localeCompare(b.date));
  const next = remaining.find((task) => task.id === activeId) ?? due[0]?.task ?? remaining[0] ?? null;
  const dueText = due.length === 0 ? null :
    due[0].date < today ? "Overdue since " + format(parseISO(due[0].date), "d MMM yyyy") :
    due[0].date === today ? "Due today" : "Due " + format(parseISO(due[0].date), "d MMM yyyy");
  return {
    count: picked.length, done, daytime: remaining.length - evening, evening, next,
    firstDue: due[0]?.task ?? null, dueText,
  };
}

export function pendingChanges(edits: string[], deletes: string[], subtaskDeletes: string[]) {
  return new Set([...edits, ...deletes]).size + new Set(subtaskDeletes).size;
}

// Ignore late completions and local review dismissals. Keep this session's most
// recent confirmed timestamp through failures and clear it on sign-out.
export function syncTime(last: number | null, prev: SyncState, next: SyncState, event: SyncEvent, now: number) {
  if (next.status === "disabled" || next.status === "signedOut") return null;
  if (prev !== next && next.status === "synced" &&
      (event.type === "settled" && event.outcome.ok ||
       event.type === "reviewResolved" && prev.status === "needsReview" && prev.saving)) return now;
  return last;
}

export function readerLabel(status: unknown, now: number, errorCode?: string) {
  // Older servers can provide briefings without recording read times. Never
  // rotate a grant or fetch a briefing to probe status, as that changes it.
  const unsupported = "Read times aren't set up yet";
  if (errorCode !== undefined) {
    return ["PGRST202", "42883", "42703"].includes(errorCode) ? unsupported : "Unavailable";
  }
  if (!status || typeof status !== "object" || !("active" in status)) return "Unavailable";
  if (status.active === false) return "Access off";
  if (status.active !== true) return "Unavailable";
  if (!("last_read_at" in status)) return unsupported;
  if (status.last_read_at === null) return "No recorded read";
  const stamp = typeof status.last_read_at === "string" ? Date.parse(status.last_read_at) : NaN;
  if (!Number.isFinite(stamp) || stamp > now + 60_000) return "Unavailable";
  const age = now - stamp;
  const date = format(new Date(stamp), "d MMM, h:mm a");
  return age >= 86_400_000 ? date + " · Refresh briefing" : date;
}
