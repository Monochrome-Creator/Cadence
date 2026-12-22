import { syncTime } from "@/lib/daily-focus";
import { deadlineIso } from "@/lib/deadline";
import { shallow } from "zustand/vanilla/shallow";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  addDays,
  addMonths,
  addWeeks,
  format,
  differenceInCalendarDays,
  parseISO,
  startOfWeek,
  subDays,
} from "date-fns";

import {
  deleteTaskRemote,
  ensureUserRow,
  isSupabaseConfigured,
  pullCategories,
  pullDailyPlan,
  pullGoals,
  pullMandala,
  pullMemento,
  pullTasks,
  pushCategories,
  pushDailyPlan,
  pushGoals,
  pushMandala,
  pushMemento,
  pushTasks,
  refreshSession,
  type SyncOutcome,
} from "./cloud-sync";
import {
  TIMER_DURATIONS,
  TIMER_MODES,
  initial as initialTimer,
  isDue,
  secondsLeft,
  transition as timerTransition,
  type TimerMode,
  type TimerState,
} from "@/lib/machines/timer";
import {
  initial as initialPrompts,
  transition as promptTransition,
  type PromptId,
  type PromptQueue,
} from "@/lib/machines/prompts";
import {
  initial as initialSync,
  isSyncRunning,
  transition as syncTransition,
  type SyncEvent,
  type SyncFailure,
  type SyncState,
} from "@/lib/machines/sync";
import {
  MAX_TODAY_TASKS,
  completeTask as asCompleted,
  activeToday,
  countActiveToday,
  isDueToReopen,
} from "@/lib/task-lifecycle";

import { milestoneWeights } from "@/lib/milestone-progress";

/* -------------------------------- demo mode ------------------------------- */

/**
 * Demo mode lets a visitor explore Cadence with a throwaway sample workspace
 * that is fully isolated from any signed-in account:
 *   - the store persists to a separate localStorage namespace (`cadence-demo`),
 *   - cloud sync is disabled (CloudSyncProvider short-circuits, and the cloud
 *     layer's getUserId() refuses to resolve a user while the flag is set),
 * so demo edits never read or write the real user's data.
 *
 * The flag is read synchronously at module load (client only) and only flips
 * across a full document load, which enterDemo()/exitDemo() force.
 */
export const DEMO_FLAG_KEY = "cadence-demo-mode";
export const DEMO_STORAGE_KEY = "cadence-demo";

export const IS_DEMO =
  typeof window !== "undefined" &&
  window.localStorage.getItem(DEMO_FLAG_KEY) === "1";

const cloudEnabled = isSupabaseConfigured && !IS_DEMO;
const LOCKED = "cadence:locked";
const LEGACY = "cadence-store";
const scopedStorage = cloudEnabled && typeof window !== "undefined";

export function enterDemo(): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(DEMO_FLAG_KEY, "1");
  // Hard navigation so the store module re-initialises in its demo namespace.
  window.location.replace("/");
}

export function exitDemo(): void {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(DEMO_FLAG_KEY);
  window.location.replace("/login");
}

export const TASK_STATUSES = [
  "Working on it",
  "On-Going",
  "Stuck",
  "Done",
  "Not Started",
  "Inbox",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export type TaskPriority = "Low" | "Medium" | "High" | "Critical";

/**
 * The "Four Pillars" of the life-OS: the high-level life areas a task can be
 * attributed to. A task with no pillar is a general/untagged item. `Personal_IP`
 * is stored with an underscore (DB-safe enum value); the UI renders it as
 * "Personal IP" — see src/lib/life-pillars.ts.
 */
export const LIFE_PILLARS = [
  "Wealth",
  "Health",
  "Career",
  "Personal_IP",
] as const;

export type LifePillar = (typeof LIFE_PILLARS)[number];

/** How often a task repeats. 'none' is a one-off task. */
export type Recurrence =
  | "none"
  | "daily"
  | "weekly"
  | "monthly"
  | "quarterly";

/** Nesting depth of a subtask: L1 (direct child), L2 (grandchild), or L3 (great-grandchild). */
export type SubtaskLevel = "L1" | "L2" | "L3";

/**
 * A micro-task is either open ("todo"), completed ("done"), or "cancelled" —
 * crossed out because it can't / won't be finished. Cancelled rows are treated
 * as resolved (100%) by the roll-ups so they never drag a card's progress down.
 */
export type SubtaskStatus = "todo" | "done" | "cancelled";

export interface Subtask {
  id: string;
  title: string;
  status: SubtaskStatus;
  level: SubtaskLevel;
  /**
   * Manual completion of an ordinary open micro-task, from 0 to 100.
   * Weighted milestones earn their share when checked.
   */
  percent?: number;
  /** Optional per-micro-task due date as a yyyy-MM-dd string. */
  deadline?: string;
}

/**
 * Sentinel stored in `Task.deadline` when the user explicitly chose "this task
 * needs no deadline" (vs. "" = simply not set yet). It flows through Supabase
 * unchanged (the column is text) and every renderer extracts yyyy-MM-dd before
 * displaying, so it never shows up as literal text — but it keeps the task out
 * of the missing-deadline reminder.
 */
export const NO_DEADLINE = "none";

export interface Task {
  id: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  /**
   * Due date stored as a yyyy-MM-dd string. "" when unset; the {@link NO_DEADLINE}
   * sentinel when the user explicitly opted out of a deadline.
   */
  deadline: string;
  /** Free-form grouping label. Defaults to "General". */
  category: string;
  /** Optional second-level grouping within a category ("" when unset). */
  subcategory: string;
  /**
   * Which "Four Pillars" life area this task serves (Wealth/Health/Career/
   * Personal_IP). Undefined for general, unattributed tasks. Powers the
   * dashboard's Balance widget and the colored pillar badges on cards.
   */
  lifePillar?: LifePillar;
  /** Repeat interval; see src/lib/task-lifecycle.ts for what finishing one means. */
  recurrence: Recurrence;
  /**
   * Calendar-period identifier of the period in which this recurring task was
   * last completed — e.g. "2026-06-14" (daily), "2026-W24" (weekly), "2026-06"
   * (monthly), "2026-Q2" (quarterly). When a recurring task is Done and this no
   * longer matches the current period, {@link refreshRecurringTasks} reopens it.
   * Undefined for one-off tasks and recurring tasks that have never completed.
   */
  lastCompletedPeriod?: string;
  pomodorosLogged: number;
  /** Manual sort position for drag-and-drop ordering (ascending). */
  order: number;
  /**
   * Manually-set completion percent (0–100). Only consulted when the task has
   * NO micro-tasks — once children exist, progress is the read-only roll-up of
   * their completion (see effectiveTaskProgress). Undefined on tasks
   * created before this field, treated as 0.
   */
  progress?: number;
  /**
   * When true, the task is an "after-hours" item — surfaced under a separate
   * "This Evening" header on the dashboard to keep workday and evening work
   * psychologically apart. Undefined/false means a normal daytime task.
   */
  isEvening?: boolean;
  /**
   * GTD "Today" promotion flag. A workspace task (status !== "Inbox") with
   * isToday true is a non-negotiable Daily Action item surfaced on the Dashboard;
   * false/undefined keeps it in the Workspace master backlog. The number of
   * *active* (non-Done) today-tasks is capped at {@link MAX_TODAY_TASKS}.
   */
  isToday?: boolean;
  /**
   * The North Star goal this task is contributing toward. Links the day-to-day
   * work on the board to a bigger-picture objective so context is never lost.
   * Undefined for tasks not tied to any goal.
   */
  goalId?: string;
  /**
   * How many times this task's deadline has been pushed back via the overdue
   * review. Drives the "moved N×" badge and the 3-strikes escalation that stops
   * the user from endlessly rescheduling. Undefined/0 means never postponed.
   */
  postponeCount?: number;
  subtasks: Subtask[];
}

/** Numeric depth per level, for roll-up math. */
const SUBTASK_LEVEL_NUM: Record<SubtaskLevel, number> = { L1: 1, L2: 2, L3: 3 };

/** Clamp a raw percent into the 0–100 integer range. */
export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export interface SubtaskRollup {
  /** Completion of this row, from 0 to 100. */
  percent: number;
  /** Whether the row accepts manual percentage edits. */
  editable: boolean;
}

/**
 * Effective completion of a leaf micro-task. A checked-off row counts as 100%
 * even if its percent was never set, so the checkbox and the percent field stay
 * in agreement and both feed the roll-ups identically.
 */
function leafPercent(subtask: Subtask): number {
  // A cancelled row is resolved: it counts as fully closed so the card can still
  // reach 100% without the abandoned step holding it back.
  if (subtask.status === "cancelled") return 100;
  return Math.max(
    subtask.status === "done" ? 100 : 0,
    clampPercent(subtask.percent ?? 0)
  );
}

/**
 * Per-row completion for the micro-task list. Each micro-task is its own unit of
 * work: a row's percent reflects only its own state (a checked or cancelled row
 * is 100%, otherwise its manually-set percent) — it is NOT a roll-up of its
 * children. Parent rows (those with deeper rows beneath them) aren't directly
 * editable; you complete them with their own checkbox. Keeping L1/L2/L3 as
 * independent steps means finishing a deep L3 doesn't mark its ancestors — or
 * the whole task — complete.
 */
export function computeSubtaskRollups(
  subtasks: Subtask[]
): Record<string, SubtaskRollup> {
  if (milestoneWeights(subtasks)) {
    return Object.fromEntries(subtasks.map(step => [
      step.id,
      { percent: step.status === "done" ? 100 : 0, editable: false },
    ]));
  }
  const n = subtasks.length;
  const level = subtasks.map((s) => SUBTASK_LEVEL_NUM[s.level]);

  const hasChildren = (i: number): boolean => {
    for (let j = i + 1; j < n; j++) {
      if (level[j] <= level[i]) break; // block closed by a same/shallower row
      if (level[j] === level[i] + 1) return true;
    }
    return false;
  };

  const out: Record<string, SubtaskRollup> = {};
  for (let i = 0; i < n; i++) {
    out[subtasks[i].id] = {
      percent: leafPercent(subtasks[i]),
      editable: !hasChildren(i),
    };
  }
  return out;
}

/** Weighted milestones earn their share on completion. Other checklists use mean progress. */
export function computeTaskProgress(subtasks: Subtask[]): number {
  if (subtasks.length === 0) return 0;
  const weights = milestoneWeights(subtasks);
  if (weights) {
    return subtasks.reduce((sum, step, i) => sum + (step.status === "done" ? weights[i] : 0), 0);
  }
  const total = subtasks.reduce((sum, s) => sum + leafPercent(s), 0);
  return Math.round(total / subtasks.length);
}

function toggleSubtaskStatus(
  tasks: Task[],
  taskId: string,
  subtaskId: string,
  status: "done" | "cancelled",
): Task[] {
  return tasks.map(task => {
    if (task.id !== taskId) return task;
    const steps = task.subtasks;
    const index = steps.findIndex(step => step.id === subtaskId);
    if (index < 0) return task;

    const nextStatus = steps[index].status === status ? "todo" : status;
    let end = index + 1;
    // Each weighted milestone is checked individually. Ordinary outline rows
    // keep the existing behaviour of toggling their whole descendant block.
    if (!milestoneWeights(steps)) {
      const depth = SUBTASK_LEVEL_NUM[steps[index].level];
      while (end < steps.length && SUBTASK_LEVEL_NUM[steps[end].level] > depth) end++;
    }
    return {
      ...task,
      subtasks: steps.map((step, i) =>
        i >= index && i < end ? { ...step, status: nextStatus } : step
      ),
    };
  });
}

/**
 * Effective completion percent shown on a Main Task's progress bar. A task
 * marked Done always reads 100% (so the dropdown/checkbox can force-complete it
 * regardless of its children). Otherwise it's the roll-up of its micro-tasks
 * when any exist, or the user's manual `progress` override when the task has no
 * children — this is what keeps an empty task's percentage field editable.
 */
export function effectiveTaskProgress(task: Task): number {
  if (task.status === "Done") return 100;
  if (task.subtasks.length > 0) return computeTaskProgress(task.subtasks);
  return clampPercent(task.progress ?? 0);
}

/**
 * A "North Star" goal — a high-level life objective that tasks can be linked
 * to, giving individual work items a bigger-picture context. Goals can
 * optionally belong to a life pillar (pulling in that pillar's color treatment)
 * or be fully independent. The `status` field drives the /goals page split
 * between active and achieved goals.
 */
export interface Goal {
  id: string;
  title: string;
  /** One-line motivational description or "why this matters". */
  description: string;
  /** Target achievement date as yyyy-MM-dd ("" when open-ended). */
  targetDate: string;
  /** Optional pillar association for visual grouping and color. */
  lifePillar?: LifePillar;
  status: "active" | "done";
  order: number;
}

/**
 * A single "success behaviour" — a concrete action that represents what winning
 * looks like inside a {@link Theme}. Rendered two ways from one dataset: as a
 * chip in the simplified Goals-page view and as one of the 64 action cells in
 * the Mandala grid. `order` (0..7) fixes its slot so both views stay
 * deterministic.
 */
export interface Behaviour {
  id: string;
  title: string;
  /** 0..7 slot within its theme — drives grid cell placement. */
  order: number;
  /** Marked "focus this week" — surfaces on the dashboard behaviour strip. */
  activeThisWeek?: boolean;
  /** true = recurring habit; false/undefined = one-off task. */
  recurring?: boolean;
  /** yyyy-MM-dd of last completion — drives "done this week" + neglect. */
  lastCompletedDate?: string;
}

/**
 * A Mandala theme — one of up to 8 free-text areas surrounding the core.
 * Holds up to 8 {@link Behaviour}s. Optionally tagged to a Life Pillar so
 * behaviour completions flow into the existing per-pillar `history` tracking.
 */
export interface Theme {
  id: string;
  title: string;
  /** 0..7 — which outer 3×3 block / card position it occupies. */
  order: number;
  /** Optional bridge to the Four Pillars for color + Balance/neglect tracking. */
  lifePillar?: LifePillar;
  behaviours: Behaviour[];
}

/**
 * A snapshot of a just-deleted Mandala item, kept on a transient (never
 * persisted/synced) stack so an accidental delete can be undone — via the
 * toast's Undo button or Cmd/Ctrl+Z. Deep-copied at delete time so restoring
 * reinstates the exact item, id and order included.
 */
export type DeletedMandalaItem =
  | { kind: "theme"; theme: Theme }
  | { kind: "behaviour"; themeId: string; behaviour: Behaviour };

/** Max depth of the Mandala undo stack. */
const UNDO_LIMIT = 20;

/** Default life expectancy (years) for the Memento Mori "life in weeks" grid. */
const DEFAULT_LIFE_EXPECTANCY_YEARS = 83;

/** One day's logged productivity, keyed by local `yyyy-MM-dd` in `history`. */
export interface DayActivity {
  /** Completed focus (Pomodoro) sessions that day. */
  sessions: number;
  /** Tasks marked Done that day. */
  tasksDone: number;
  /**
   * Weighted effort points earned that day — the sum of completed tasks'
   * priority-based point values (see TASK_POINTS). Drives the Daily Goal and
   * streak. Optional so days logged before this field default to 0.
   */
  points?: number;
  /**
   * Per-pillar completion counts for that day — how many tasks tagged to each
   * life pillar were finished. Drives the dashboard Balance widget's trailing
   * 7-day view. Optional/sparse: only pillars with completions appear, and days
   * logged before this field default to none.
   */
  pillars?: Partial<Record<LifePillar, number>>;
}

/** Derived consistency metrics shown on the home dashboard. */
export interface HistoryStats {
  /** Consecutive active days ending today (or yesterday if today is unlogged). */
  streak: number;
  /** Longest run of consecutive active days ever recorded. */
  bestStreak: number;
  /** Current week Mon→Sun, each a dot state for the streak strip. */
  days: ("done" | "today" | "off")[];
  /** Trailing 7-day focus-session counts (oldest → today) for the sparkline. */
  week: number[];
}

/**
 * Weighted effort points a task is worth when completed, by priority. Higher-
 * priority work counts for more so the daily goal can't be gamed by clearing a
 * pile of trivial tasks, while small chores still earn something.
 */
export const TASK_POINTS: Record<TaskPriority, number> = {
  Critical: 5,
  High: 3,
  Medium: 2,
  Low: 1,
};

/** Effort points a task contributes toward the daily goal / streak. */
export function taskPoints(priority: TaskPriority): number {
  return TASK_POINTS[priority];
}

/**
 * Daily effort-point target. Drives both the dashboard's Daily Goal ring and
 * the streak: a day counts toward the streak once this many weighted points
 * have been earned from completed tasks.
 */
export const DAILY_GOAL_POINTS = 10;

/* -------------------------------------------------------------------------- */
/*                          Daily Plan (auto-planner)                         */
/* -------------------------------------------------------------------------- */

/** Today as a local yyyy-MM-dd string (date-only, for plan/period comparisons). */
export function todayKey(date: Date = new Date()): string {
  return format(date, "yyyy-MM-dd");
}

/** The auto-generated plan for one calendar day. */
export interface DailyPlan {
  /** yyyy-MM-dd this plan was generated for. */
  date: string;
  /**
   * Snapshot of the workspace focus tasks (isToday) captured when this day's
   * plan was built. Not rendered directly — the focus list reads the live
   * isToday flag — but kept so the next-day rollover can detect which focus
   * tasks went unfinished and surface them in the review.
   */
  mainTaskIds: string[];
  /**
   * Tasks the user hand-picked for today via the "Focus" button — a separate,
   * self-curated focus list they clear as the day's manual work. Optional so
   * plans synced before this field round-trip cleanly.
   */
  manualTaskIds?: string[];
}

/** A pending "you missed these" review surfaced on the next app open. */
export interface PendingReview {
  /** The plan-date whose main tasks went unfinished. */
  date: string;
  /** Tasks from that day's plan that were still incomplete when the day rolled. */
  taskIds: string[];
}

/**
 * A day's plan split for rendering: the `main` focus list (driven entirely by
 * the workspace "Send to Today" / isToday mark) and the user's hand-picked
 * `manual` focus tasks pulled forward from a missed day.
 */
export interface DailyPlanView {
  main: Task[];
  manual: Task[];
}

/**
 * Resolve the Daily Plan for rendering. There is no auto-ranking: `main` is
 * exactly the tasks the user marked as focus in the Workspace (isToday), in
 * board order. `manual` follows the user's review "Today" picks, excluding any
 * already in `main` so a task never shows twice. Done tasks stay in their list
 * so the user still sees the win.
 */
export function resolveDailyPlan(
  plan: DailyPlan | null,
  tasks: Task[]
): DailyPlanView {
  const main = tasks
    .filter((t) => t.isToday && t.status !== "Inbox")
    .sort((a, b) => a.order - b.order);
  if (!plan) return { main, manual: [] };
  const mainIds = new Set(main.map((t) => t.id));
  const byId = new Map(tasks.map((t) => [t.id, t] as const));
  const manual = [...new Set(plan.manualTaskIds ?? [])]
    .filter((id) => !mainIds.has(id))
    .map((id) => byId.get(id))
    .filter((t): t is Task => t != null && t.status !== "Inbox");
  return { main, manual };
}

/** Priority ordering for focus suggestions (lower = more pressing). */
const SUGGEST_PRIORITY_RANK: Record<TaskPriority, number> = {
  Critical: 0,
  High: 1,
  Medium: 2,
  Low: 3,
};

/**
 * Rank actionable tasks the user has NOT already pulled into focus, so the
 * Daily Plan can nudge one suggestion at a time. Order: overdue (earliest
 * first) > due today > everything else by priority then board order. Done and
 * Inbox tasks, and anything already marked `isToday`, are excluded.
 */
export function suggestFocusCandidates(tasks: Task[], today: string): Task[] {
  return tasks
    .filter((t) => !t.isToday && t.status !== "Done" && t.status !== "Inbox")
    .map((t) => {
      const iso = deadlineIso(t.deadline);
      const bucket = iso && iso < today ? 0 : iso === today ? 1 : 2;
      return { t, iso, bucket };
    })
    .sort((a, b) => {
      if (a.bucket !== b.bucket) return a.bucket - b.bucket;
      if (a.bucket === 0 && a.iso && b.iso && a.iso !== b.iso) {
        return a.iso < b.iso ? -1 : 1;
      }
      const pr = SUGGEST_PRIORITY_RANK[a.t.priority] - SUGGEST_PRIORITY_RANK[b.t.priority];
      if (pr !== 0) return pr;
      return a.t.order - b.t.order;
    })
    .map((x) => x.t);
}

/** A day's earned effort points (tolerating legacy days with no `points`). */
function dayPoints(day: DayActivity | undefined): number {
  return day?.points ?? 0;
}

/** A day counts toward a streak once it hits the daily effort-point goal. */
function isDayActive(history: Record<string, DayActivity>, key: string): boolean {
  return dayPoints(history[key]) >= DAILY_GOAL_POINTS;
}

/** Return a new history with today's `field` incremented by one. */
function bumpHistory(
  history: Record<string, DayActivity>,
  field: "sessions" | "tasksDone" | "points"
): Record<string, DayActivity> {
  const key = format(new Date(), "yyyy-MM-dd");
  const prev = history[key] ?? { sessions: 0, tasksDone: 0, points: 0 };
  return { ...history, [key]: { ...prev, [field]: (prev[field] ?? 0) + 1 } };
}

/**
 * Record a completed task in today's log: bumps the task count by one and adds
 * its weighted effort points. Both feed the Daily Goal and streak. When the
 * task is attributed to a life pillar, that pillar's daily count is also
 * incremented so the Balance widget can show a trailing-7-day breakdown.
 */
function logTaskCompletion(
  history: Record<string, DayActivity>,
  points: number,
  pillar?: LifePillar
): Record<string, DayActivity> {
  const key = format(new Date(), "yyyy-MM-dd");
  const prev = history[key] ?? { sessions: 0, tasksDone: 0, points: 0 };
  return {
    ...history,
    [key]: {
      ...prev,
      tasksDone: prev.tasksDone + 1,
      points: (prev.points ?? 0) + points,
      pillars: pillar
        ? { ...prev.pillars, [pillar]: (prev.pillars?.[pillar] ?? 0) + 1 }
        : prev.pillars,
    },
  };
}

/**
 * Pure derivation of the dashboard's consistency metrics from the daily log.
 * Computed in the component (via useMemo) so it always reflects the live date.
 */
export function computeHistoryStats(
  history: Record<string, DayActivity>
): HistoryStats {
  const key = (d: Date) => format(d, "yyyy-MM-dd");
  const today = new Date();
  const todayKey = key(today);

  // Current streak: walk back from today (or yesterday, so a not-yet-logged
  // today doesn't reset the count) while each day stays active.
  let streak = 0;
  let cursor = isDayActive(history, todayKey) ? today : subDays(today, 1);
  while (isDayActive(history, key(cursor))) {
    streak++;
    cursor = subDays(cursor, 1);
  }

  // Best streak: longest run of consecutive calendar days in the log.
  const activeKeys = Object.keys(history)
    .filter((k) => isDayActive(history, k))
    .sort();
  let bestStreak = 0;
  let run = 0;
  let prev: string | null = null;
  for (const k of activeKeys) {
    run = prev && key(addDays(parseISO(prev), 1)) === k ? run + 1 : 1;
    bestStreak = Math.max(bestStreak, run);
    prev = k;
  }
  bestStreak = Math.max(bestStreak, streak);

  // Current-week strip, Monday→Sunday.
  const weekStart = startOfWeek(today, { weekStartsOn: 1 });
  const days = Array.from({ length: 7 }, (_, i) => {
    const k = key(addDays(weekStart, i));
    if (k === todayKey) return "today" as const;
    return isDayActive(history, k) ? ("done" as const) : ("off" as const);
  });

  // Trailing 7-day session sparkline (oldest → today, so the last bar is today).
  const week = Array.from(
    { length: 7 },
    (_, i) => history[key(subDays(today, 6 - i))]?.sessions ?? 0
  );

  return { streak, bestStreak, days, week };
}

// The cloud connection status and its rules live in src/lib/machines/sync.ts.

/**
 * A held-back "offline changes vs. cloud" comparison, surfaced when a reconnect
 * would otherwise overwrite unsynced local edits. The sync-review modal reads
 * this and lets the user Apply (push local) or Discard (take cloud). Runtime-only
 * (never persisted): it's a transient decision prompt, not durable data.
 */
export interface PendingSync {
  /** The cloud copy we'd adopt on Discard. */
  cloudTasks: Task[];
  /** Local tasks with edits/creations not yet confirmed synced. */
  localTasks: Task[];
  /** Ids of unsynced (edited/created) local tasks. */
  unsyncedIds: string[];
  /** Ids deleted locally but not yet confirmed removed from the cloud. */
  deletedIds: string[];
}

/* -------------------------------------------------------------------------- */
/*                          GTD "Today" capacity rule                         */
/* -------------------------------------------------------------------------- */

// The Daily Action limit and its count live in src/lib/task-lifecycle.ts.
export { MAX_TODAY_TASKS, countActiveToday as countActiveTodayTasks };

/* -------------------------------------------------------------------------- */
/*                               Pomodoro engine                              */
/* -------------------------------------------------------------------------- */

// Modes, durations and the timer's states live in src/lib/machines/timer.ts.
export { TIMER_DURATIONS, TIMER_MODES, type TimerMode };

/** A long break is triggered after every N completed focus sessions. */
export const SESSIONS_BEFORE_LONG_BREAK = 4;

export const TIMER_MODE_LABELS: Record<TimerMode, string> = {
  focus: "Focus",
  shortBreak: "Short Break",
  longBreak: "Long Break",
};

/* -------------------------------------------------------------------------- */
/*                                   Store                                    */
/* -------------------------------------------------------------------------- */

interface ProdState {
  accountId: string | null;
  // Board
  tasks: Task[];
  /** Managed, ordered list of board categories (columns). Persists empty ones. */
  categories: string[];
  /** North Star goals — the big objectives tasks are working toward. */
  goals: Goal[];
  /** Mandala themes (up to 8), each holding up to 8 success behaviours. */
  themes: Theme[];
  /** The Mandala core label — the center-of-center focus ("" when unset). */
  mandalaCore: string;
  /**
   * LIFO stack of recently-deleted Mandala items for undo. Transient — excluded
   * from `partialize` so it never persists or syncs. Capped at {@link UNDO_LIMIT}.
   */
  deletedMandala: DeletedMandalaItem[];
  /**
   * Memento Mori — birth date (yyyy-MM-dd) powering the "life in weeks" grid
   * on the mobile Timer page. "" when unset (shows a one-time setup prompt).
   */
  mementoBirthDate: string;
  /** Assumed life expectancy in years sizing the grid (default 83). */
  mementoLifeExpectancy: number;
  /** 0-based week indices (from birth) explicitly checked off by the user. */
  mementoCheckedWeeks: number[];
  activeTaskId: string | null;
  /** Daily productivity log keyed by local `yyyy-MM-dd` — powers the streak. */
  history: Record<string, DayActivity>;
  /**
   * The auto-generated plan for the current day (1–2 main tasks). Regenerated
   * when the calendar day rolls over via {@link ensureDailyPlan}. Null until the
   * first plan is built.
   */
  dailyPlan: DailyPlan | null;
  /**
   * A "you missed these" review for the previous day's unfinished plan, surfaced
   * once on the next app open. Cleared as soon as the user responds so it never
   * nags repeatedly. Null when there's nothing to review.
   */
  pendingReview: PendingReview | null;

  // Cloud sync
  /**
   * True once the first load has settled: local data is restored and the first
   * cloud pull has finished or been skipped. Never goes back to false, so a
   * screen gated on it does not unmount when a later sign-in pulls again.
   */
  localReady: boolean;
  /**
   * True once the cloud pull for the current sign-in has finished (or there is
   * no cloud). Reset on sign-in so effects that need fresh data run again; gate
   * rendering on `localReady` instead.
   */
  isHydrated: boolean;
  /**
   * Cloud sync status, including the offline-changes review when one is
   * waiting: src/lib/machines/sync.ts.
   */
  sync: SyncState;
  lastSyncAt: number | null;
  /**
   * Durable offline outbox: task ids with local edits/creations that haven't
   * been confirmed synced to the cloud. Persisted so unsynced work survives a
   * reload/idle-timeout and isn't silently overwritten by the next cloud pull.
   */
  unsyncedTaskIds: string[];
  /** Durable outbox for deletions not yet confirmed removed from the cloud. */
  unsyncedDeletedIds: string[];
  /**
   * Durable outbox of subtask ids the user deleted that the cloud hasn't
   * confirmed removed. A push deletes exactly these — never "every subtask
   * this device doesn't know about", which would wipe subtasks added
   * elsewhere (e.g. via the API) by a device holding a stale copy.
   */
  unsyncedDeletedSubtaskIds: string[];

  // Timer
  timer: TimerState;
  /** The clock reading the countdown is shown against; TimerClock advances it. */
  timerNow: number;
  sessionsCompleted: number;
  /** Monotonic counter bumped on every completed session — drives the chime. */
  completions: number;

  /** Which self-opening dialog has the screen: src/lib/machines/prompts.ts. */
  prompts: PromptQueue;

  // Board actions
  addTask: (
    task: Omit<
      Task,
      "id" | "order" | "subtasks" | "category" | "subcategory" | "recurrence"
    > &
      Partial<Pick<Task, "category" | "subcategory" | "recurrence">>
  ) => void;
  updateTask: (id: string, updates: Partial<Omit<Task, "id">>) => void;
  /**
   * Bumps a task straight to "High" priority — used by the dashboard's
   * Approaching Deadlines alerts to escalate an under-prioritised task in one
   * click.
   */
  escalatePriority: (id: string) => void;
  /**
   * Promotes a workspace task onto the Dashboard's Daily Action list (isToday).
   * Enforces the GTD capacity rule: returns false WITHOUT mutating when the
   * active today-count is already at {@link MAX_TODAY_TASKS}, so the caller can
   * surface the "capacity reached" toast. Returns true once promoted.
   */
  sendTaskToToday: (id: string) => boolean;
  swapRequests: string[];
  resolveTodaySwap: (incomingId: string, outgoingId?: string) => void;
  /**
   * Push an overdue task's deadline to a new date and bump its postpone count —
   * the counter the overdue review uses to escalate after repeated slips.
   */
  postponeTask: (id: string, newDeadline: string) => void;
  /**
   * Skips a recurring task's current occurrence by advancing its deadline along
   * its OWN cadence to the next occurrence — so postponing a repeated task from
   * the overdue review never drifts its repeat day the way a hand-picked date
   * would. No-op for one-off tasks. Does not bump the postpone counter.
   */
  skipRecurrence: (id: string) => void;
  /** Demotes a Daily Action task back to the Workspace backlog (clears isToday). */
  removeTaskFromToday: (id: string) => void;
  /**
   * Escape hatch: sends a workspace task back to the Inbox holding pen and
   * clears any Today promotion so it leaves both the board and the dashboard.
   */
  returnTaskToInbox: (id: string) => void;
  /**
   * Stops a task from spawning future clones by clearing its recurrence back to
   * "none" — backs the Scheduled Tasks manager's "Cancel Recurrence" button.
   */
  cancelRecurrence: (id: string) => void;
  /** Manually overwrite the logged Pomodoro session count for a task. */
  updateTaskSessions: (taskId: string, newSessionCount: number) => void;
  deleteTask: (id: string) => void;
  reorderTasks: (activeId: string, overId: string) => void;
  /**
   * Moves a task into `targetCategory` and repositions it relative to `overId`
   * (or appends it to the end when `overId` is null). Powers cross-category
   * drag-and-drop between grouped board columns.
   */
  moveTask: (
    activeId: string,
    overId: string | null,
    targetCategory: string
  ) => void;
  /** Appends a new category column. Trims, ignores blanks and duplicates. */
  addCategory: (name: string) => void;
  /**
   * Replaces the category list with a new ordered array — used by the board's
   * drag-to-reorder sections feature. Deduplicates and filters blanks.
   */
  reorderCategories: (orderedNames: string[]) => void;
  /**
   * Renames a category and re-tags every task that used the old name. No-op for
   * the protected "General" bucket or when the target name already exists.
   */
  renameCategory: (oldName: string, newName: string) => void;
  /**
   * Removes a category column and reassigns any tasks it held to "General" so
   * no task is lost. "General" itself cannot be deleted.
   */
  deleteCategory: (name: string) => void;
  /**
   * Completes a task. One-off tasks simply go Done; a recurring task is marked
   * Done and stamped with the current calendar period — it stays a SINGLE card
   * (no clones) and {@link refreshRecurringTasks} reopens it next period.
   * `updateTask` with `status: "Done"` does the same, so no caller can skip
   * the stamp.
   */
  completeTask: (taskId: string) => void;
  /**
   * Reopens recurring tasks whose completion period has elapsed: a Done weekly
   * task becomes available again next calendar week, monthly next month, etc.
   * Resets its micro-tasks/progress and rolls a stale deadline into the current
   * period. Idempotent — a no-op when nothing has rolled over. Call on app open
   * and on day change.
   */
  refreshRecurringTasks: () => void;
  /**
   * Ensures {@link dailyPlan} targets today, regenerating it when the calendar
   * day has rolled over. On rollover it also captures the previous day's
   * unfinished main tasks into {@link pendingReview} (once). Idempotent.
   */
  ensureDailyPlan: () => void;
  /** Dismiss the missed-task review without further action ("Skip for now"). */
  dismissReview: () => void;
  /** Hand-pick a task into today's manual focus list (the "Focus" button). */
  planMoveToToday: (taskId: string) => void;
  /** Remove a task from today's focus (auto or manual), back to the backlog. */
  planRemoveFromToday: (taskId: string) => void;
  /** Mark every manual-focus task done — the "Clear for the day" affordance. */
  clearManualFocus: () => void;
  /** Complete a reviewed missed task in place, then drop it from the review. */
  planCompleteTask: (taskId: string) => void;
  addSubtask: (taskId: string, title: string, level: SubtaskLevel) => void;
  /**
   * Inserts a blank micro-task immediately after `afterSubtaskId` at the given
   * level (used for inline nested creation). Returns the new subtask's id so
   * the caller can focus it. No-op (returns null) if the parent isn't found.
   */
  insertSubtaskAfter: (
    taskId: string,
    afterSubtaskId: string,
    level: SubtaskLevel
  ) => string | null;
  updateSubtask: (
    taskId: string,
    subtaskId: string,
    updates: Partial<Omit<Subtask, "id">>
  ) => void;
  /**
   * Removes a micro-task and its descendant block — the contiguous deeper rows
   * that follow it in the outline (e.g. deleting an L1 also drops its L2/L3
   * children) so the hierarchy never ends up with orphaned rows.
   */
  deleteSubtask: (taskId: string, subtaskId: string) => void;
  /**
   * Reorders a micro-task within its task by moving `activeId` to where
   * `overId` currently sits (drag-and-drop). The new array position persists as
   * `subtask_order` on the next sync.
   */
  reorderSubtasks: (
    taskId: string,
    activeId: string,
    overId: string
  ) => void;
  /**
   * Toggle a milestone individually or a regular outline row with its descendants.
   */
  toggleSubtaskComplete: (taskId: string, subtaskId: string) => void;
  /**
   * Crosses a micro-task out as "cancelled" (can't / won't finish) and cascades
   * the state to its descendant block, mirroring {@link toggleSubtaskComplete}.
   * Toggling an already-cancelled row reopens it back to "todo".
   */
  toggleSubtaskCancelled: (taskId: string, subtaskId: string) => void;
  /** Create a new North Star goal. */
  addGoal: (goal: Omit<Goal, "id" | "order">) => void;
  /** Update any fields on an existing goal. */
  updateGoal: (id: string, updates: Partial<Omit<Goal, "id">>) => void;
  /**
   * Delete a goal and clear its reference from any tasks that were linked to
   * it, so no task is left with a dangling goalId.
   */
  deleteGoal: (id: string) => void;

  /** Set the Mandala core (center) label. */
  setMandalaCore: (title: string) => void;
  /** Add a new theme (no-op past 8). */
  addTheme: (title: string) => void;
  /** Update a theme's title/order/pillar. */
  updateTheme: (
    id: string,
    updates: Partial<Omit<Theme, "id" | "behaviours">>
  ) => void;
  /** Delete a theme and all its behaviours. */
  deleteTheme: (id: string) => void;
  /** Add a behaviour to a theme (no-op past 8 within that theme). */
  addBehaviour: (themeId: string, title: string) => void;
  /** Update a behaviour's fields. */
  updateBehaviour: (
    themeId: string,
    behaviourId: string,
    updates: Partial<Omit<Behaviour, "id">>
  ) => void;
  /** Delete a behaviour from a theme. */
  deleteBehaviour: (themeId: string, behaviourId: string) => void;
  /** Toggle a behaviour's "active this week" flag. */
  toggleBehaviourActive: (themeId: string, behaviourId: string) => void;
  /**
   * Mark a behaviour done today: stamps lastCompletedDate and, when its theme
   * is pillar-tagged, bumps today's per-pillar count so it flows into the
   * Balance widget and weekly-neglect logic.
   */
  completeBehaviour: (themeId: string, behaviourId: string) => void;
  /**
   * Restore the most recently deleted Mandala theme/behaviour (LIFO). No-op
   * when the undo stack is empty or the target would exceed the 8-item cap.
   */
  undoDeleteMandala: () => void;

  /** Set the Memento Mori birth date (yyyy-MM-dd). */
  setMementoBirthDate: (date: string) => void;
  /** Set the assumed life expectancy in years. */
  setMementoLifeExpectancy: (years: number) => void;
  /** Toggle a week's explicit "showed up" check-in on/off. */
  toggleMementoWeek: (weekIndex: number) => void;

  setActiveTask: (id: string | null) => void;

  /**
   * Pulls cloud state into the store (or seeds the cloud from local state on a
   * first run). Safe to call multiple times; intended for app mount.
   */
  hydrate: () => Promise<void>;
  /**
   * Manual "refresh from cloud" — re-pulls the latest cloud state on demand
   * (unlike `hydrate`, which only runs once at mount). Re-entrant-safe and
   * always fails soft: a network error keeps the local data and flips the
   * status to "offline" rather than throwing.
   */
  forceSync: () => Promise<void>;
  /**
   * Resolves the offline-changes review by pushing the unsynced local edits
   * (and deletions) to the cloud, then re-pulling the merged canonical set.
   */
  applyPendingSync: () => Promise<void>;
  /**
   * Resolves the offline-changes review by discarding the local-only unsynced
   * changes and adopting the cloud copy instead.
   */
  discardPendingSync: () => void;
  /** Reports a sign-in or connection event from outside the store to the sync machine. */
  syncEvent: (event: SyncEvent) => void;
  /**
   * Wipes the persisted local cache and resets in-memory state to empty. Called
   * on explicit sign-out so no account data lingers on a shared device.
   */
  clearLocalData: () => void;

  // Timer actions
  startTimer: () => void;
  pauseTimer: () => void;
  resetTimer: () => void;
  switchMode: (mode: TimerMode) => void;
  tick: (now: number) => void;
  completeIfDue: (now: number) => void;

  // Prompt queue (components use the usePrompt hook, not these directly)
  requestPrompt: (id: PromptId) => void;
  releasePrompt: (id: PromptId) => void;
}

const initialTasks: Task[] = [
  {
    id: "task-1",
    title: "Draft Q3 product roadmap",
    status: "Working on it",
    priority: "High",
    deadline: "2026-06-07",
    category: "Work",
    subcategory: "Planning",
    recurrence: "none",
    pomodorosLogged: 3,
    order: 0,
    subtasks: [
      {
        id: "subtask-1a",
        title: "Collect stakeholder input",
        status: "done",
        level: "L1",
      },
      {
        id: "subtask-1b",
        title: "Draft milestone timeline",
        status: "todo",
        level: "L1",
      },
    ],
  },
  {
    id: "task-2",
    title: "Fix PDF import parser edge cases",
    status: "Stuck",
    priority: "Critical",
    deadline: "2026-05-31",
    category: "Work",
    subcategory: "Bug fixes",
    recurrence: "none",
    pomodorosLogged: 5,
    order: 1,
    subtasks: [],
  },
  {
    id: "task-3",
    title: "Write onboarding documentation",
    status: "Not Started",
    priority: "Medium",
    deadline: "2026-06-14",
    category: "Learning",
    subcategory: "",
    recurrence: "weekly",
    pomodorosLogged: 0,
    order: 2,
    subtasks: [],
  },
  {
    id: "task-4",
    title: "Ship dark mode toggle",
    status: "Done",
    priority: "Low",
    deadline: "2026-05-24",
    category: "General",
    subcategory: "",
    recurrence: "none",
    pomodorosLogged: 4,
    order: 3,
    subtasks: [],
  },
];

/** Seed columns: the canonical buckets the demo tasks live in. */
const initialCategories = ["Work", "Learning", "General"];

/** Sample workspace for demo mode — a fictional indie maker's board, distinct
 *  from the default seed so the sandbox reads as someone else's account. */
const demoCategories = ["Studio", "Side Project", "Life"];

const demoTasks: Task[] = [
  {
    id: "demo-1",
    title: "Storyboard the launch trailer",
    status: "Working on it",
    priority: "High",
    deadline: "2026-06-22",
    category: "Studio",
    subcategory: "Video",
    recurrence: "none",
    pomodorosLogged: 2,
    order: 0,
    subtasks: [
      { id: "demo-1a", title: "Write the script", status: "done", level: "L1" },
      { id: "demo-1b", title: "Sketch key frames", status: "todo", level: "L1" },
    ],
  },
  {
    id: "demo-2",
    title: "Record demo voiceover",
    status: "Not Started",
    priority: "Medium",
    deadline: "2026-06-24",
    category: "Studio",
    subcategory: "Audio",
    recurrence: "none",
    pomodorosLogged: 0,
    order: 1,
    subtasks: [],
  },
  {
    id: "demo-3",
    title: "Set up the landing-page waitlist",
    status: "Stuck",
    priority: "Critical",
    deadline: "2026-06-20",
    category: "Side Project",
    subcategory: "Growth",
    recurrence: "none",
    pomodorosLogged: 3,
    order: 2,
    subtasks: [],
  },
  {
    id: "demo-4",
    title: "Reply to beta tester feedback",
    status: "Working on it",
    priority: "Medium",
    deadline: "2026-06-19",
    category: "Side Project",
    subcategory: "Support",
    recurrence: "weekly",
    pomodorosLogged: 1,
    order: 3,
    subtasks: [],
  },
  {
    id: "demo-5",
    title: "Plan weekend hiking trip",
    status: "Not Started",
    priority: "Low",
    deadline: "2026-06-26",
    category: "Life",
    subcategory: "",
    recurrence: "none",
    pomodorosLogged: 0,
    order: 4,
    subtasks: [],
  },
  {
    id: "demo-6",
    title: "Meal prep for the week",
    status: "Done",
    priority: "Low",
    deadline: "2026-06-15",
    category: "Life",
    subcategory: "",
    recurrence: "weekly",
    pomodorosLogged: 2,
    order: 5,
    subtasks: [],
  },
];

/**
 * Distinct categories present on the given tasks, in first-seen order, always
 * including the "General" fallback. Used to seed the managed list on first run.
 */
function deriveCategories(tasks: Task[]): string[] {
  const seen: string[] = [];
  for (const task of tasks) {
    const key = task.category.trim() || "General";
    if (!seen.includes(key)) seen.push(key);
  }
  if (!seen.includes("General")) seen.push("General");
  return seen;
}

/** Decide which mode follows a completed session. */
function getNextMode(
  completedMode: TimerMode,
  sessionsCompletedAfter: number
): TimerMode {
  if (completedMode !== "focus") {
    // Any break is followed by a focus session.
    return "focus";
  }
  return sessionsCompletedAfter % SESSIONS_BEFORE_LONG_BREAK === 0
    ? "longBreak"
    : "shortBreak";
}

/**
 * Advance a yyyy-MM-dd deadline forward by recurrence intervals until it lands
 * on or after `from` (today by default) — so a recurring task that was overdue
 * by several periods gets a due date in the current period, not just +1 from a
 * long-past date. Falls back to `from` when the stored deadline is empty/invalid.
 */
function advanceDeadlineToCurrentPeriod(
  deadline: string,
  recurrence: Recurrence,
  from: Date
): string {
  if (deadline === NO_DEADLINE) return deadline;
  const day = deadlineIso(deadline);
  if (!day) return format(from, "yyyy-MM-dd");
  let next = parseISO(day);
  const days = differenceInCalendarDays(from, next);
  if (days <= 0) return day;
  if (recurrence === "daily") return format(from, "yyyy-MM-dd");
  if (recurrence === "weekly") return format(addWeeks(next, Math.ceil(days / 7)), "yyyy-MM-dd");
  // Keep the original month-end clamping semantics, even across leap years.
  const months = recurrence === "quarterly" ? 3 : 1;
  while (differenceInCalendarDays(from, next) > 0) next = addMonths(next, months);
  return format(next, "yyyy-MM-dd");
}


/* -------------------------------------------------------------------------- */
/*                          Debounced cloud pushes                            */
/* -------------------------------------------------------------------------- */
/**
 * Collects task ids touched by recent mutations and flushes them to the cloud
 * after a short idle window, coalescing bursts of edits into one round-trip.
 * No-op when Supabase is not configured.
 */
let pushTimer: ReturnType<typeof setTimeout> | null = null;
const pendingTaskIds = new Set<string>();
// A sign-out invalidates in-flight pulls and queued saves, even if the next
// account is already connected when the first request finally resolves.
let syncGeneration = 0;

/** Every change of sync status goes through the machine in src/lib/machines/sync.ts. */
function sendSync(event: SyncEvent): void {
  const sessionEnded = event.type === "signedOut" || event.type === "disabled";
  if (sessionEnded) syncGeneration++;
  if (sessionEnded || event.type === "reviewNeeded") {
    if (pushTimer !== null) clearTimeout(pushTimer);
    pushTimer = null;
    pendingTaskIds.clear();
  }
  useProdStore.setState((state) => {
    const sync = syncTransition(state.sync, event);
    if (sync === state.sync) return state;
    return { sync, lastSyncAt: syncTime(state.lastSyncAt, state.sync, sync, event, Date.now()) };
  });
}

const OFFLINE: SyncFailure = { ok: false, reason: "network" };

/**
 * Marks task ids as locally-dirty (unsynced) in the durable outbox. A re-edited
 * id also drops out of the deletion outbox — it clearly exists again.
 */
function markUnsynced(ids: string[]): void {
  useProdStore.setState((state) => {
    const next = new Set(state.unsyncedTaskIds);
    for (const id of ids) next.add(id);
    if (next.size === state.unsyncedTaskIds.length && !state.unsyncedDeletedIds.length) return state;
    return {
      unsyncedTaskIds: [...next],
      unsyncedDeletedIds: state.unsyncedDeletedIds.filter(
        (d) => !ids.includes(d)
      ),
    };
  });
}

/** A confirmation covers only the immutable task snapshots that were sent. */
function clearUnsynced(sent: Task[]): void {
  const snapshots = new Set(sent);
  useProdStore.setState((state) => {
    const confirmed = new Set(state.tasks.filter(task => snapshots.has(task)).map(task => task.id));
    return { unsyncedTaskIds: state.unsyncedTaskIds.filter(id => !confirmed.has(id)) };
  });
}

/**
 * Builds a {@link PendingSync} when the outbox holds changes that a cloud
 * overwrite would clobber. Returns null when there's nothing to protect (the
 * common case), so the caller can adopt the cloud copy freely.
 */
function buildPendingSync(
  state: ProdState,
  cloudTasks: Task[]
): PendingSync | null {
  const unsyncedIds = state.unsyncedTaskIds;
  const deletedIds = state.unsyncedDeletedIds;
  const localOnly = state.tasks.filter((t) => unsyncedIds.includes(t.id));
  // Only prompt when there's a real local change to review — either an
  // edited/created task still present locally, or a pending deletion.
  if (localOnly.length === 0 && deletedIds.length === 0) return null;
  return {
    cloudTasks,
    localTasks: state.tasks,
    unsyncedIds,
    deletedIds,
  };
}

// Quick Add and the timer can change tasks while a review is on screen.
// Re-present the latest changes before a save or discard can replace them.
function refreshChangedReview(review: PendingSync, cloudTasks = review.cloudTasks): boolean {
  const state = useProdStore.getState();
  if (state.tasks === review.localTasks) return false;
  const pending = buildPendingSync(state, cloudTasks);
  if (!pending) return false;
  sendSync({ type: "reviewChanged", pending });
  return true;
}

/**
 * Ids deleteSubtask removes: the target plus the contiguous deeper rows that
 * follow it (its children in the outline-derived hierarchy).
 */
function removedSubtaskIds(tasks: Task[], taskId: string, subtaskId: string): string[] {
  const subtasks = tasks.find((t) => t.id === taskId)?.subtasks ?? [];
  const index = subtasks.findIndex((s) => s.id === subtaskId);
  if (index === -1) return [];
  const targetLevel = SUBTASK_LEVEL_NUM[subtasks[index].level];
  let end = index + 1;
  while (end < subtasks.length && SUBTASK_LEVEL_NUM[subtasks[end].level] > targetLevel) {
    end += 1;
  }
  return subtasks.slice(index, end).map((s) => s.id);
}

/** Drops confirmed-deleted subtask ids from the durable outbox. */
function clearDeletedSubtasks(ids: string[]): void {
  useProdStore.setState((state) => ({
    unsyncedDeletedSubtaskIds: state.unsyncedDeletedSubtaskIds.filter(
      (id) => !ids.includes(id)
    ),
  }));
}

function queueTaskPush(getState: () => ProdState, taskIds: string[]): void {
  if (!cloudEnabled) return;
  // Track the edit in the durable outbox first so it survives a reload/idle
  // even if the debounced push below never lands (offline/expired token).
  markUnsynced(taskIds);
  if (getState().sync.status === "needsReview" || (scopedStorage && !getState().accountId)) return;
  for (const id of taskIds) pendingTaskIds.add(id);
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    const ids = new Set(pendingTaskIds);
    pendingTaskIds.clear();
    const tasks = getState().tasks.filter((task) => ids.has(task.id));
    if (tasks.length === 0) return;
    const removed = [...getState().unsyncedDeletedSubtaskIds];
    sendSync({ type: "started", by: "background" });
    const generation = syncGeneration;
    void pushTasks(tasks, removed).then((outcome) => {
      if (generation !== syncGeneration) return;
      sendSync({ type: "settled", by: "background", outcome });
      // Only clear the outbox on a confirmed success — a failed push keeps the
      // ids marked so the next reconnect can recover them.
      if (outcome.ok) {
        clearUnsynced(tasks);
        clearDeletedSubtasks(removed);
      }
    });
  }, 400);
}

/** Convenience: push every current task (used for reorders/seeding). */
function queueAllTasksPush(getState: () => ProdState): void {
  queueTaskPush(
    getState,
    getState().tasks.map((task) => task.id)
  );
}

/**
 * The one pull pipeline, for the first load after sign-in (`initial`) and for every
 * later refresh. They differ only where marked: a refresh first renews the session
 * and flushes edits still waiting to be pushed; the first load seeds the category
 * list when the cloud has none.
 */
async function runSync({ initial }: { initial: boolean }): Promise<void> {
  const generation = syncGeneration;
  const get = useProdStore.getState;
  const set = useProdStore.setState;
  // Offline changes are waiting for a decision: pulling now could adopt the cloud
  // copy underneath the open review.
  if (scopedStorage && !get().accountId) return;
  if (get().sync.status === "needsReview" || isSyncRunning(get().sync)) return;
  const wasSignedOut = get().sync.status === "signedOut";
  sendSync({ type: "started", by: "sync" });
  const settle = (outcome: SyncOutcome) =>
    sendSync({ type: "settled", by: "sync", outcome });
  try {
    if (!initial) {
      // Renew the auth session up front so a wedged/expired token (after the tab
      // sat idle) is refreshed before any read/write. This is what makes the
      // "Reconnect" button recover instead of reusing the dead token.
      const hasSession = await refreshSession();
      if (generation !== syncGeneration) return;
      if (!hasSession && scopedStorage && !wasSignedOut) {
        settle(OFFLINE);
        return;
      }
      if (!hasSession && wasSignedOut) {
        // Still nobody signed in: say so, rather than calling it "Offline".
        sendSync({ type: "signedOut" });
        return;
      }

      // Flush any debounced task edits first so local changes reach the cloud
      // before we overwrite local state with the pulled cloud copy.
      if (pushTimer !== null) {
        clearTimeout(pushTimer);
        pushTimer = null;
        const ids = new Set(pendingTaskIds);
        pendingTaskIds.clear();
        const pending = get().tasks.filter((t) => ids.has(t.id));
        if (pending.length > 0) {
          const removed = [...get().unsyncedDeletedSubtaskIds];
          const outcome = await pushTasks(pending, removed);
          if (generation !== syncGeneration) return;
          if (!outcome.ok) {
            settle(outcome);
            return;
          }
          // Confirmed — drop these from the outbox so they don't trip the guard.
          clearUnsynced(pending);
          clearDeletedSubtasks(removed);
        }
      }

      // On the first load this already ran in CloudSyncProvider's
      // onAuthStateChange handler, which fires only after Supabase has confirmed
      // a valid session — eliminating the startup race where the access token
      // may not yet be ready.
      await ensureUserRow();
      if (generation !== syncGeneration) return;
    }

    const cloudTasks = await pullTasks();
    if (generation !== syncGeneration) return;
    if (cloudTasks === null) {
      // Read failed (offline, signed out, or timeout) — stay on local state and
      // flag the disconnect.
      settle(OFFLINE);
      return;
    }
    if (initial && scopedStorage) recoverLegacyCache(cloudTasks);
    if (cloudTasks.length > 0 || get().unsyncedTaskIds.length || get().unsyncedDeletedIds.length) {
      // Guard unsynced local edits: if the durable outbox holds changes the
      // cloud copy would clobber, pause and surface the sync-review modal
      // instead of silently overwriting the user's offline work.
      const guard = buildPendingSync(get(), cloudTasks);
      if (guard) {
        sendSync({ type: "reviewNeeded", pending: guard });
        return;
      }
      // Cloud is the source of truth on subsequent devices/sessions.
      set({ tasks: cloudTasks });
    } else if (get().tasks.length > 0) {
      // Cloud is empty: seed it from local so nothing is lost. If this fails
      // (e.g. users FK row not yet created), surface the real reason — a network
      // drop shows "offline", an auth/schema rejection shows "error" — so we
      // never display a false "Synced" nor a false "Offline".
      const outcome = await pushTasks(get().tasks);
      if (generation !== syncGeneration) return;
      if (!outcome.ok) {
        settle(outcome);
        return;
      }
    }

    // Managed category list: adopt the cloud copy. Only the first load seeds it
    // when the cloud has none; a refresh leaves the local list alone.
    const cloudCategories = await pullCategories();
    if (generation !== syncGeneration) return;
    if (cloudCategories === null) {
      // Read failed — keep the local list.
    } else if (cloudCategories.length > 0) {
      set({ categories: cloudCategories });
    } else if (initial) {
      const seeded = deriveCategories(get().tasks);
      set({ categories: seeded });
      await pushCategories(seeded);
      if (generation !== syncGeneration) return;
    }

    // Daily plan + pending review: adopt the cloud copy when present so the
    // plan and missed-task review follow the user across devices.
    const cloudPlan = await pullDailyPlan();
    if (generation !== syncGeneration) return;
    if (cloudPlan) {
      set({
        dailyPlan: cloudPlan.plan ?? get().dailyPlan,
        pendingReview: cloudPlan.review ?? get().pendingReview,
      });
    }
    // North Star goals: adopt the cloud copy when present, or seed it from
    // local so existing local data isn't lost.
    const cloudGoals = await pullGoals();
    if (generation !== syncGeneration) return;
    if (cloudGoals === null) {
      // Read failed — keep the local list.
    } else if (cloudGoals.length > 0) {
      set({ goals: cloudGoals });
    } else if (get().goals.length > 0) {
      await pushGoals(get().goals);
      if (generation !== syncGeneration) return;
    }
    // Mandala (core + themes): adopt the cloud copy when present, or seed it
    // from local.
    const cloudMandala = await pullMandala();
    if (generation !== syncGeneration) return;
    if (cloudMandala === null) {
      // Read failed — keep local.
    } else if (cloudMandala.themes.length > 0 || cloudMandala.core) {
      set({ themes: cloudMandala.themes, mandalaCore: cloudMandala.core });
    } else if (get().themes.length > 0 || get().mandalaCore) {
      await pushMandala({ core: get().mandalaCore, themes: get().themes });
      if (generation !== syncGeneration) return;
    }
    // Memento Mori: adopt the cloud copy when present, or seed it from local.
    const cloudMemento = await pullMemento();
    if (generation !== syncGeneration) return;
    if (cloudMemento === null) {
      // Read failed — keep local.
    } else if (cloudMemento.birthDate) {
      set({
        mementoBirthDate: cloudMemento.birthDate,
        mementoLifeExpectancy: cloudMemento.lifeExpectancyYears,
        mementoCheckedWeeks: cloudMemento.checkedWeeks,
      });
    } else if (get().mementoBirthDate) {
      await pushMemento({
        birthDate: get().mementoBirthDate,
        lifeExpectancyYears: get().mementoLifeExpectancy,
        checkedWeeks: get().mementoCheckedWeeks,
      });
    }

    if (generation !== syncGeneration) return;
    settle({ ok: true });
  } catch (error) {
    if (generation !== syncGeneration) return;
    console.error(`[cadence] ${initial ? "hydrate" : "forceSync"} failed`, error);
    settle(OFFLINE);
  }
}

/** Persist the managed category list to the cloud (no-op when unconfigured). */
function pushCategoriesIfCloud(getState: () => ProdState): void {
  if (!cloudEnabled) return;
  void pushCategories(getState().categories);
}

/** Persist the daily plan + pending review to the cloud (no-op when unconfigured). */
function pushDailyPlanIfCloud(getState: () => ProdState): void {
  if (!cloudEnabled) return;
  const { dailyPlan, pendingReview } = getState();
  void pushDailyPlan({ plan: dailyPlan, review: pendingReview });
}

/** Persist the North Star goals to the cloud (no-op when unconfigured). */
function pushGoalsIfCloud(getState: () => ProdState): void {
  if (!cloudEnabled) return;
  void pushGoals(getState().goals);
}

/** Persist the Mandala core + themes to the cloud (no-op when unconfigured). */
function pushMandalaIfCloud(getState: () => ProdState): void {
  if (!cloudEnabled) return;
  const { mandalaCore, themes } = getState();
  void pushMandala({ core: mandalaCore, themes });
}

/** Persist Memento Mori (birth date, life expectancy, checked weeks) to the cloud. */
function pushMementoIfCloud(getState: () => ProdState): void {
  if (!cloudEnabled) return;
  const { mementoBirthDate, mementoLifeExpectancy, mementoCheckedWeeks } =
    getState();
  void pushMemento({
    birthDate: mementoBirthDate,
    lifeExpectancyYears: mementoLifeExpectancy,
    checkedWeeks: mementoCheckedWeeks,
  });
}

// Zustand calls storage after every set, including clock ticks. Our persisted
// collections are immutable, so comparing the selected references is sufficient.
function taskStorage() {
  const storage = createJSONStorage<Partial<ProdState>>(() => localStorage);
  if (!storage) return;
  let previous: Partial<ProdState> | undefined;
  return {
    ...storage,
    setItem(name: string, value: { state: Partial<ProdState>; version?: number }) {
      if (name === LOCKED || shallow(previous, value.state)) return;
      storage.setItem(name, value);
      previous = value.state;
    },
    removeItem(name: string) {
      previous = undefined;
      if (name !== LOCKED) storage.removeItem(name);
    },
  };
}

export const useProdStore = create<ProdState>()(
  persist(
    (set, get) => ({
  accountId: null,
  tasks: scopedStorage ? [] : initialTasks,
  swapRequests: [],
  categories: initialCategories,
  goals: [],
  themes: [],
  mandalaCore: "",
  deletedMandala: [],
  mementoBirthDate: "",
  mementoLifeExpectancy: DEFAULT_LIFE_EXPECTANCY_YEARS,
  mementoCheckedWeeks: [],
  activeTaskId: null,
  history: {},
  dailyPlan: null,
  pendingReview: null,

  localReady: false,
  isHydrated: false,
  // "Connecting" when cloud is on (the pull runs once sign-in is confirmed);
  // "disabled" when the app is purely local.
  sync: initialSync(cloudEnabled),
  lastSyncAt: null,
  unsyncedTaskIds: [],
  unsyncedDeletedIds: [],
  unsyncedDeletedSubtaskIds: [],

  timer: initialTimer,
  timerNow: 0,
  sessionsCompleted: 0,
  completions: 0,
  prompts: initialPrompts,

  addTask: (task) => {
    const full = activeToday(task) && countActiveToday(get().tasks) >= MAX_TODAY_TASKS;
    const newId = `task-${crypto.randomUUID()}`;
    set((state) => {
      const maxOrder = state.tasks.reduce(
        (max, t) => Math.max(max, t.order),
        -1
      );
      return {
        tasks: [
          ...state.tasks,
          {
            ...task,
            id: newId,
            ...(full ? { isToday: false } : {}),
            order: maxOrder + 1,
            category: task.category ?? "General",
            subcategory: task.subcategory ?? "",
            recurrence: task.recurrence ?? "none",
            subtasks: [],
          },
        ],
      };
    });
    if (full) get().sendTaskToToday(newId);
    queueTaskPush(get, [newId]);
  },
  updateTask: (id, updates) => {
    const existing = get().tasks.find((task) => task.id === id);
    if (!existing) return;
    const next = { ...existing, ...updates };
    const overflow = activeToday(next) && !activeToday(existing) &&
      countActiveToday(get().tasks) >= MAX_TODAY_TASKS;
    if (overflow) next.isToday = false;
    const becameDone = next.status === "Done" && existing.status !== "Done";
    const updated = becameDone ? asCompleted(next, new Date()) : next;
    set((state) => ({
      tasks: state.tasks.map((task) => task.id === id ? updated : task),
      ...(overflow ? { swapRequests: [...new Set([...state.swapRequests, id])] } : {}),
      history: becameDone
        ? logTaskCompletion(state.history, taskPoints(next.priority), next.lifePillar)
        : state.history,
    }));
    queueTaskPush(get, [id]);
  },
  escalatePriority: (id) => get().updateTask(id, { priority: "High" }),
  sendTaskToToday: (id) => {
    const { tasks } = get();
    const target = tasks.find((t) => t.id === id);
    // No-op for unknown or already-promoted tasks (idempotent, frees no slot).
    if (!target || target.isToday) return true;
    // Enforce the capacity cap BEFORE mutating, so a blocked promotion leaves
    // state untouched and the caller can show the "capacity reached" toast.
    if (target.status === "Inbox" || target.status === "Done") return true;
    if (countActiveToday(tasks) >= MAX_TODAY_TASKS) {
      set((s) => ({ swapRequests: [...new Set([...s.swapRequests, id])] }));
      return false;
    }
    get().updateTask(id, { isToday: true });
    return true;
  },
  resolveTodaySwap: (incomingId, outgoingId) => {
    const { tasks, swapRequests } = get();
    if (!swapRequests.includes(incomingId)) return;
    const incoming = tasks.find(t => t.id === incomingId);
    const remaining = swapRequests.filter(id => id !== incomingId);
    if (!outgoingId || !incoming || incoming.isToday || ["Done", "Inbox"].includes(incoming.status)) {
      set({ swapRequests: remaining });
      return;
    }
    const full = countActiveToday(tasks) >= MAX_TODAY_TASKS;
    if (full && !tasks.some(t => t.id === outgoingId && activeToday(t))) return;
    // Both changes share a single state update and a single cloud upsert.
    set({
      swapRequests: remaining,
      tasks: tasks.map(t => t.id === incomingId ? { ...t, isToday: true }
        : full && t.id === outgoingId ? { ...t, isToday: false } : t),
    });
    queueTaskPush(get, full ? [incomingId, outgoingId] : [incomingId]);
  },
  postponeTask: (id, newDeadline) => {
    const target = get().tasks.find((t) => t.id === id);
    if (!target) return;
    get().updateTask(id, {
      deadline: newDeadline,
      postponeCount: (target.postponeCount ?? 0) + 1,
    });
  },
  skipRecurrence: (id) => {
    const target = get().tasks.find((t) => t.id === id);
    if (!target || target.recurrence === "none") return;
    // Advance along the task's own interval to the next occurrence on/after
    // tomorrow. This mirrors refreshRecurringTasks' roll-forward, so the repeat
    // day stays anchored to the original cadence instead of drifting.
    const base = target.deadline || format(new Date(), "yyyy-MM-dd");
    const next = advanceDeadlineToCurrentPeriod(
      base,
      target.recurrence,
      addDays(new Date(), 1)
    );
    get().updateTask(id, { deadline: next });
  },
  removeTaskFromToday: (id) => get().updateTask(id, { isToday: false }),
  returnTaskToInbox: (id) =>
    get().updateTask(id, { status: "Inbox", isToday: false }),
  cancelRecurrence: (id) => get().updateTask(id, { recurrence: "none" }),
  updateTaskSessions: (taskId, newSessionCount) => {
    // Clamp to a non-negative integer — sessions can't be fractional or negative.
    const sessions = Math.max(0, Math.floor(newSessionCount));
    if (!Number.isFinite(sessions)) return;
    set((state) => ({
      tasks: state.tasks.map((task) =>
        task.id === taskId ? { ...task, pomodorosLogged: sessions } : task
      ),
    }));
    queueTaskPush(get, [taskId]);
  },
  deleteTask: (id) => {
    set((state) => ({
      tasks: state.tasks.filter((task) => task.id !== id),
      // Clear the focus selection if the active task is being removed.
      activeTaskId: state.activeTaskId === id ? null : state.activeTaskId,
      // A deleted task is no longer an unsynced edit; record it as a pending
      // deletion instead so the removal survives an offline gap.
      unsyncedTaskIds: state.unsyncedTaskIds.filter((t) => t !== id),
      unsyncedDeletedIds:
        cloudEnabled && !state.unsyncedDeletedIds.includes(id)
          ? [...state.unsyncedDeletedIds, id]
          : state.unsyncedDeletedIds,
    }));
    if (cloudEnabled) {
      sendSync({ type: "started", by: "background" });
      const generation = syncGeneration;
      void deleteTaskRemote(id).then((outcome) => {
        if (generation !== syncGeneration) return;
        sendSync({ type: "settled", by: "background", outcome });
        if (outcome.ok) {
          set((state) => ({
            unsyncedDeletedIds: state.unsyncedDeletedIds.filter((t) => t !== id),
          }));
        }
      });
    }
  },
  reorderTasks: (activeId, overId) => {
    set((state) => {
      if (activeId === overId) return {};
      // Work on a stable, order-sorted copy so positions are deterministic.
      const sorted = [...state.tasks].sort((a, b) => a.order - b.order);
      const from = sorted.findIndex((t) => t.id === activeId);
      const to = sorted.findIndex((t) => t.id === overId);
      if (from === -1 || to === -1) return {};

      const [moved] = sorted.splice(from, 1);
      sorted.splice(to, 0, moved);

      // Re-pack order values to 0..n-1 to keep them contiguous.
      const reindexed = sorted.map((task, index) => ({
        ...task,
        order: index,
      }));
      return { tasks: reindexed };
    });
    // Reordering re-packs every task's `order`, so push them all.
    queueAllTasksPush(get);
  },
  moveTask: (activeId, overId, targetCategory) => {
    set((state) => {
      // Deterministic, order-sorted working copy.
      const sorted = [...state.tasks].sort((a, b) => a.order - b.order);
      const fromIndex = sorted.findIndex((t) => t.id === activeId);
      if (fromIndex === -1) return {};

      const [moved] = sorted.splice(fromIndex, 1);
      const relocated = { ...moved, category: targetCategory };

      // Insert at the hovered card's slot, or append when dropping on the
      // empty area of a column.
      let toIndex = sorted.length;
      if (overId && overId !== activeId) {
        const overIndex = sorted.findIndex((t) => t.id === overId);
        if (overIndex !== -1) toIndex = overIndex;
      }
      sorted.splice(toIndex, 0, relocated);

      return { tasks: sorted.map((task, index) => ({ ...task, order: index })) };
    });
    // Re-packs every task's `order` (and changes one category), so push all.
    queueAllTasksPush(get);
  },
  addCategory: (name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    let changed = false;
    set((state) => {
      const exists = state.categories.some(
        (c) => c.toLowerCase() === trimmed.toLowerCase()
      );
      if (exists) return {};
      changed = true;
      return { categories: [...state.categories, trimmed] };
    });
    if (changed) pushCategoriesIfCloud(get);
  },
  reorderCategories: (orderedNames) => {
    const unique = [...new Set(orderedNames.filter(Boolean))];
    set({ categories: unique });
    pushCategoriesIfCloud(get);
  },
  renameCategory: (oldName, newName) => {
    const trimmed = newName.trim();
    if (!trimmed || oldName === "General") return;
    let changed = false;
    set((state) => {
      if (!state.categories.includes(oldName)) return {};
      // Block renames that would collide with another existing column.
      if (
        trimmed !== oldName &&
        state.categories.some(
          (c) => c.toLowerCase() === trimmed.toLowerCase()
        )
      ) {
        return {};
      }
      changed = true;
      return {
        categories: state.categories.map((c) => (c === oldName ? trimmed : c)),
        tasks: state.tasks.map((task) =>
          task.category === oldName ? { ...task, category: trimmed } : task
        ),
      };
    });
    if (changed) {
      pushCategoriesIfCloud(get);
      queueAllTasksPush(get);
    }
  },
  deleteCategory: (name) => {
    if (name === "General") return;
    let changed = false;
    set((state) => {
      if (!state.categories.includes(name)) return {};
      changed = true;
      return {
        categories: state.categories.filter((c) => c !== name),
        // Reassign orphaned tasks to General so nothing is lost.
        tasks: state.tasks.map((task) =>
          task.category === name ? { ...task, category: "General" } : task
        ),
      };
    });
    if (changed) {
      pushCategoriesIfCloud(get);
      queueAllTasksPush(get);
    }
  },
  completeTask: (taskId) => get().updateTask(taskId, { status: "Done" }),
  refreshRecurringTasks: () => {
    const now = new Date();
    const reopened: string[] = [];
    const overflow: string[] = [];
    let slots = MAX_TODAY_TASKS - countActiveToday(get().tasks);
    set((state) => {
      const tasks = state.tasks.map((task) => {
        // One-off, not Done, or still inside the period it was completed in.
        if (!isDueToReopen(task, now)) return task;
        // The period has elapsed: reopen a fresh occurrence in place.
        reopened.push(task.id);
        const keep = task.isToday && slots > 0;
        if (keep) slots--;
        else if (task.isToday) overflow.push(task.id);
        return {
          ...task,
          status: "Not Started" as TaskStatus,
          ...(task.isToday && !keep ? { isToday: false } : {}),
          lastCompletedPeriod: undefined,
          pomodorosLogged: 0,
          progress: 0,
          deadline: task.deadline
            ? advanceDeadlineToCurrentPeriod(task.deadline, task.recurrence, now)
            : task.deadline,
          subtasks: task.subtasks.map((s) => ({
            ...s,
            status: "todo" as SubtaskStatus,
            percent: 0,
          })),
        };
      });
      return reopened.length > 0
        ? { tasks, swapRequests: [...new Set([...state.swapRequests, ...overflow])] }
        : state;
    });
    if (reopened.length > 0) queueTaskPush(get, reopened);
  },
  ensureDailyPlan: () => {
    const today = todayKey();
    const { dailyPlan, pendingReview, tasks } = get();

    // Already planned for today — nothing to roll over.
    if (dailyPlan && dailyPlan.date === today) return;

    // Rolling into a new day: capture the previous plan's unfinished focus
    // tasks (auto + manual) as a one-time review, unless one's already pending.
    let nextReview = pendingReview;
    if (dailyPlan && dailyPlan.date < today && pendingReview === null) {
      const byId = new Map(tasks.map((t) => [t.id, t] as const));
      const prevIds = [
        ...dailyPlan.mainTaskIds,
        ...(dailyPlan.manualTaskIds ?? []),
      ];
      const seen = new Set<string>();
      const missed = prevIds.filter((id) => {
        if (seen.has(id)) return false;
        seen.add(id);
        const t = byId.get(id);
        return t != null && t.status !== "Done";
      });
      if (missed.length > 0) {
        nextReview = { date: dailyPlan.date, taskIds: missed };
      }
    }

    // Snapshot the current workspace focus marks so tomorrow's rollover can
    // tell which of today's focus tasks went unfinished. A fresh day starts
    // with an empty manual focus list.
    const focusSnapshot = tasks.filter((t) => t.isToday).map((t) => t.id);
    set({
      dailyPlan: { date: today, mainTaskIds: focusSnapshot, manualTaskIds: [] },
      pendingReview: nextReview,
    });
    pushDailyPlanIfCloud(get);
  },
  dismissReview: () => {
    set({ pendingReview: null });
    pushDailyPlanIfCloud(get);
  },
  planMoveToToday: (taskId) => {
    set((state) => {
      const today = todayKey();
      const plan = state.dailyPlan ?? {
        date: today,
        mainTaskIds: [],
        manualTaskIds: [],
      };
      const manual = plan.manualTaskIds ?? [];
      const manualTaskIds = manual.includes(taskId)
        ? manual
        : [...manual, taskId];
      const review = state.pendingReview
        ? state.pendingReview.taskIds.filter((id) => id !== taskId)
        : [];
      return {
        dailyPlan: { date: today, mainTaskIds: plan.mainTaskIds, manualTaskIds },
        pendingReview:
          review.length > 0 ? { ...state.pendingReview!, taskIds: review } : null,
      };
    });
    pushDailyPlanIfCloud(get);
  },
  planRemoveFromToday: (taskId) => {
    // The focus list mirrors the workspace isToday mark, so removing a focus
    // task means clearing that mark; also drop it from the manual list.
    get().updateTask(taskId, { isToday: false });
    set((state) => {
      const today = todayKey();
      const plan = state.dailyPlan ?? {
        date: today,
        mainTaskIds: [],
        manualTaskIds: [],
      };
      return {
        dailyPlan: {
          date: today,
          mainTaskIds: plan.mainTaskIds.filter((id) => id !== taskId),
          manualTaskIds: (plan.manualTaskIds ?? []).filter((id) => id !== taskId),
        },
      };
    });
    pushDailyPlanIfCloud(get);
  },
  clearManualFocus: () => {
    // "Clear for the day" = mark every still-open manual-focus task complete.
    const plan = get().dailyPlan;
    const ids = (plan?.manualTaskIds ?? []).filter((id) => {
      const t = get().tasks.find((task) => task.id === id);
      return t != null && t.status !== "Done";
    });
    for (const id of ids) get().completeTask(id);
    pushDailyPlanIfCloud(get);
  },
  planCompleteTask: (taskId) => {
    // Reuse the unified completion path (handles recurring stamping too).
    get().completeTask(taskId);
    set((state) => {
      if (!state.pendingReview) return {};
      const taskIds = state.pendingReview.taskIds.filter((id) => id !== taskId);
      return {
        pendingReview: taskIds.length > 0 ? { ...state.pendingReview, taskIds } : null,
      };
    });
    pushDailyPlanIfCloud(get);
  },
  addSubtask: (taskId, title, level) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    set((state) => ({
      tasks: state.tasks.map((task) =>
        task.id === taskId
          ? {
              ...task,
              subtasks: [
                ...task.subtasks,
                {
                  id: `subtask-${crypto.randomUUID()}`,
                  title: trimmed,
                  status: "todo" as SubtaskStatus,
                  level,
                },
              ],
            }
          : task
      ),
    }));
    queueTaskPush(get, [taskId]);
  },
  insertSubtaskAfter: (taskId, afterSubtaskId, level) => {
    const task = get().tasks.find((t) => t.id === taskId);
    if (!task) return null;
    const index = task.subtasks.findIndex((s) => s.id === afterSubtaskId);
    if (index === -1) return null;

    const newId = `subtask-${crypto.randomUUID()}`;
    const newSubtask: Subtask = {
      id: newId,
      title: "",
      status: "todo" as SubtaskStatus,
      level,
    };
    set((state) => ({
      tasks: state.tasks.map((t) =>
        t.id === taskId
          ? {
              ...t,
              subtasks: [
                ...t.subtasks.slice(0, index + 1),
                newSubtask,
                ...t.subtasks.slice(index + 1),
              ],
            }
          : t
      ),
    }));
    queueTaskPush(get, [taskId]);
    return newId;
  },
  updateSubtask: (taskId, subtaskId, updates) => {
    set((state) => ({
      tasks: state.tasks.map((task) => {
        if (task.id !== taskId) return task;
        // Micro-task edits only update the progress roll-up — they never flip
        // the parent task to Done. The task is completed solely by an explicit
        // user action on the card itself.
        return {
          ...task,
          subtasks: task.subtasks.map((subtask) =>
            subtask.id === subtaskId ? { ...subtask, ...updates } : subtask
          ),
        };
      }),
    }));
    queueTaskPush(get, [taskId]);
  },
  deleteSubtask: (taskId, subtaskId) => {
    const removed = new Set(removedSubtaskIds(get().tasks, taskId, subtaskId));
    if (!removed.size) return;
    set((state) => ({
      unsyncedDeletedSubtaskIds: cloudEnabled
        ? [...state.unsyncedDeletedSubtaskIds, ...removed]
        : state.unsyncedDeletedSubtaskIds,
      tasks: state.tasks.map((task) => task.id === taskId
        ? { ...task, subtasks: task.subtasks.filter((step) => !removed.has(step.id)) }
        : task),
    }));
    queueTaskPush(get, [taskId]);
  },
  reorderSubtasks: (taskId, activeId, overId) => {
    if (activeId === overId) return;
    set((state) => ({
      tasks: state.tasks.map((task) => {
        if (task.id !== taskId) return task;
        const from = task.subtasks.findIndex((s) => s.id === activeId);
        const to = task.subtasks.findIndex((s) => s.id === overId);
        if (from === -1 || to === -1) return task;
        const next = [...task.subtasks];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        return { ...task, subtasks: next };
      }),
    }));
    queueTaskPush(get, [taskId]);
  },
  toggleSubtaskComplete: (taskId, subtaskId) => {
    set((state) => ({
      tasks: toggleSubtaskStatus(state.tasks, taskId, subtaskId, "done"),
    }));
    queueTaskPush(get, [taskId]);
  },
  toggleSubtaskCancelled: (taskId, subtaskId) => {
    set((state) => ({
      tasks: toggleSubtaskStatus(state.tasks, taskId, subtaskId, "cancelled"),
    }));
    queueTaskPush(get, [taskId]);
  },
  addGoal: (goal) => {
    set((state) => {
      const maxOrder = state.goals.reduce((max, g) => Math.max(max, g.order), -1);
      return {
        goals: [
          ...state.goals,
          { ...goal, id: `goal-${crypto.randomUUID()}`, order: maxOrder + 1 },
        ],
      };
    });
    pushGoalsIfCloud(get);
  },
  updateGoal: (id, updates) => {
    set((state) => ({
      goals: state.goals.map((g) => (g.id === id ? { ...g, ...updates } : g)),
    }));
    pushGoalsIfCloud(get);
  },
  deleteGoal: (id) => {
    set((state) => ({
      goals: state.goals.filter((g) => g.id !== id),
      // Un-link any tasks that were pointing at the deleted goal so no task
      // ends up referencing a ghost goalId.
      tasks: state.tasks.map((t) =>
        t.goalId === id ? { ...t, goalId: undefined } : t
      ),
    }));
    pushGoalsIfCloud(get);
  },

  setMandalaCore: (title) => {
    set({ mandalaCore: title });
    pushMandalaIfCloud(get);
  },
  addTheme: (title) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    let added = false;
    set((state) => {
      // Assign the smallest free slot 0..7 so `order` stays grid-addressable
      // (the 9×9 Mandala has exactly 8 outer blocks) even after delete/re-add.
      const used = new Set(state.themes.map((t) => t.order));
      let slot = 0;
      while (slot < 8 && used.has(slot)) slot++;
      if (slot >= 8) return {};
      added = true;
      return {
        themes: [
          ...state.themes,
          {
            id: `theme-${crypto.randomUUID()}`,
            title: trimmed,
            order: slot,
            behaviours: [],
          },
        ],
      };
    });
    if (added) pushMandalaIfCloud(get);
  },
  updateTheme: (id, updates) => {
    set((state) => ({
      themes: state.themes.map((t) => (t.id === id ? { ...t, ...updates } : t)),
    }));
    pushMandalaIfCloud(get);
  },
  deleteTheme: (id) => {
    set((state) => {
      const theme = state.themes.find((t) => t.id === id);
      return {
        themes: state.themes.filter((t) => t.id !== id),
        deletedMandala: theme
          ? [
              ...state.deletedMandala,
              { kind: "theme" as const, theme },
            ].slice(-UNDO_LIMIT)
          : state.deletedMandala,
      };
    });
    pushMandalaIfCloud(get);
  },
  addBehaviour: (themeId, title) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    let added = false;
    set((state) => ({
      themes: state.themes.map((t) => {
        if (t.id !== themeId || t.behaviours.length >= 8) return t;
        // Smallest free slot 0..7 — mirrors addTheme so behaviours stay
        // addressable by the 8 cells of a Mandala block.
        const used = new Set(t.behaviours.map((b) => b.order));
        let slot = 0;
        while (slot < 8 && used.has(slot)) slot++;
        if (slot >= 8) return t;
        added = true;
        return {
          ...t,
          behaviours: [
            ...t.behaviours,
            {
              id: `beh-${crypto.randomUUID()}`,
              title: trimmed,
              order: slot,
            },
          ],
        };
      }),
    }));
    if (added) pushMandalaIfCloud(get);
  },
  updateBehaviour: (themeId, behaviourId, updates) => {
    set((state) => ({
      themes: state.themes.map((t) =>
        t.id === themeId
          ? {
              ...t,
              behaviours: t.behaviours.map((b) =>
                b.id === behaviourId ? { ...b, ...updates } : b
              ),
            }
          : t
      ),
    }));
    pushMandalaIfCloud(get);
  },
  deleteBehaviour: (themeId, behaviourId) => {
    set((state) => {
      const behaviour = state.themes
        .find((t) => t.id === themeId)
        ?.behaviours.find((b) => b.id === behaviourId);
      return {
        themes: state.themes.map((t) =>
          t.id === themeId
            ? { ...t, behaviours: t.behaviours.filter((b) => b.id !== behaviourId) }
            : t
        ),
        deletedMandala: behaviour
          ? [
              ...state.deletedMandala,
              { kind: "behaviour" as const, themeId, behaviour },
            ].slice(-UNDO_LIMIT)
          : state.deletedMandala,
      };
    });
    pushMandalaIfCloud(get);
  },
  toggleBehaviourActive: (themeId, behaviourId) => {
    set((state) => ({
      themes: state.themes.map((t) =>
        t.id === themeId
          ? {
              ...t,
              behaviours: t.behaviours.map((b) =>
                b.id === behaviourId
                  ? { ...b, activeThisWeek: !b.activeThisWeek }
                  : b
              ),
            }
          : t
      ),
    }));
    pushMandalaIfCloud(get);
  },
  completeBehaviour: (themeId, behaviourId) => {
    const today = format(new Date(), "yyyy-MM-dd");
    set((state) => {
      const theme = state.themes.find((t) => t.id === themeId);
      const pillar = theme?.lifePillar;
      return {
        themes: state.themes.map((t) =>
          t.id === themeId
            ? {
                ...t,
                behaviours: t.behaviours.map((b) =>
                  b.id === behaviourId
                    ? { ...b, lastCompletedDate: today }
                    : b
                ),
              }
            : t
        ),
        // When the theme is pillar-tagged, count the completion toward that
        // pillar's day total so it flows into the Balance widget + neglect logic.
        history: pillar
          ? {
              ...state.history,
              [today]: {
                ...(state.history[today] ?? { sessions: 0, tasksDone: 0 }),
                pillars: {
                  ...state.history[today]?.pillars,
                  [pillar]:
                    (state.history[today]?.pillars?.[pillar] ?? 0) + 1,
                },
              },
            }
          : state.history,
      };
    });
    pushMandalaIfCloud(get);
  },
  undoDeleteMandala: () => {
    const stack = get().deletedMandala;
    if (stack.length === 0) return;
    const last = stack[stack.length - 1];
    set((state) => {
      const deletedMandala = state.deletedMandala.slice(0, -1);
      if (last.kind === "theme") {
        // Skip if the 8-theme cap is full or the theme somehow already exists.
        if (
          state.themes.length >= 8 ||
          state.themes.some((t) => t.id === last.theme.id)
        ) {
          return { deletedMandala };
        }
        return { themes: [...state.themes, last.theme], deletedMandala };
      }
      // Behaviour: reinsert into its theme when the theme still exists, isn't
      // full, and doesn't already hold it.
      return {
        themes: state.themes.map((t) =>
          t.id === last.themeId &&
          t.behaviours.length < 8 &&
          !t.behaviours.some((b) => b.id === last.behaviour.id)
            ? { ...t, behaviours: [...t.behaviours, last.behaviour] }
            : t
        ),
        deletedMandala,
      };
    });
    pushMandalaIfCloud(get);
  },

  setMementoBirthDate: (date) => {
    set({ mementoBirthDate: date });
    pushMementoIfCloud(get);
  },
  setMementoLifeExpectancy: (years) => {
    set({ mementoLifeExpectancy: years });
    pushMementoIfCloud(get);
  },
  toggleMementoWeek: (weekIndex) => {
    set((state) => ({
      mementoCheckedWeeks: state.mementoCheckedWeeks.includes(weekIndex)
        ? state.mementoCheckedWeeks.filter((w) => w !== weekIndex)
        : [...state.mementoCheckedWeeks, weekIndex],
    }));
    pushMementoIfCloud(get);
  },

  setActiveTask: (id) => set({ activeTaskId: id }),

  hydrate: async () => {
    if (!cloudEnabled || get().isHydrated) {
      set({ isHydrated: true, localReady: true });
      return;
    }
    const generation = syncGeneration;
    try {
      await runSync({ initial: true });
    } finally {
      if (generation === syncGeneration) set({ isHydrated: true, localReady: true });
    }
  },

  forceSync: async () => {
    // Purely local install — there's no cloud to refresh against.
    if (!cloudEnabled) return;
    await runSync({ initial: false });
  },

  applyPendingSync: async () => {
    const generation = syncGeneration;
    const { sync } = get();
    if (sync.status !== "needsReview" || sync.saving) return;
    const pending = sync.pending;
    if (refreshChangedReview(pending)) return;
    sendSync({ type: "saveStarted" });
    try {
      const hasSession = await refreshSession();
      if (generation !== syncGeneration) return;
      if (!hasSession && scopedStorage) {
        sendSync({type:"saveFailed",outcome:OFFLINE,pending});
        return;
      }
      await ensureUserRow();
      if (generation !== syncGeneration) return;
      if (refreshChangedReview(pending)) return;
      // Push the unsynced local edits/creations that are still present locally.
      const toPush = get().tasks.filter((t) =>
        pending.unsyncedIds.includes(t.id)
      );
      if (toPush.length > 0) {
        const outcome = await pushTasks(toPush, get().unsyncedDeletedSubtaskIds);
        if (generation !== syncGeneration) return;
        if (!outcome.ok) {
          // Keep the review (and the outbox) so the user can retry once the
          // connection recovers — their offline work is never dropped.
          sendSync({ type: "saveFailed", outcome, pending });
          return;
        }
      }
      // Propagate offline deletions. deleteTaskRemote reports a failure in its
      // result instead of throwing, so each outcome is checked: a delete that
      // did not reach the cloud must stay in the outbox, or the task comes back
      // on the next pull with nothing left to remove it.
      const failedDeletes: string[] = [];
      let failure: SyncFailure | null = null;
      for (const id of pending.deletedIds) {
        const outcome = await deleteTaskRemote(id);
        if (generation !== syncGeneration) return;
        if (outcome.ok) continue;
        failedDeletes.push(id);
        failure ??= outcome;
      }
      if (failure) {
        set((state) => ({
          unsyncedDeletedIds: state.unsyncedDeletedIds.filter((id) =>
            !pending.deletedIds.includes(id) || failedDeletes.includes(id)
          ),
        }));
        sendSync({
          type: "saveFailed",
          outcome: failure,
          pending: { ...pending, deletedIds: failedDeletes },
        });
        return;
      }
      const merged = await pullTasks();
      if (generation !== syncGeneration) return;
      if (!merged) {
        sendSync({ type: "saveFailed", outcome: OFFLINE, pending });
        return;
      }
      if (refreshChangedReview(pending, merged)) return;
      set({ tasks: merged, unsyncedTaskIds: [], unsyncedDeletedIds: [], unsyncedDeletedSubtaskIds: [] });
      sendSync({ type: "reviewResolved" });
    } catch (error) {
      if (generation !== syncGeneration) return;
      console.error("[cadence] applyPendingSync failed", error);
      // Keep the review so a transient failure doesn't strand the changes.
      sendSync({ type: "saveFailed", outcome: OFFLINE, pending });
    }
  },

  discardPendingSync: () => {
    const { sync } = get();
    if (sync.status !== "needsReview" || sync.saving) return;
    if (refreshChangedReview(sync.pending)) return;
    // Drop the local-only unsynced work and adopt the cloud copy wholesale.
    set({
      tasks: sync.pending.cloudTasks,
      unsyncedTaskIds: [],
      unsyncedDeletedIds: [],
      unsyncedDeletedSubtaskIds: [],
    });
    sendSync({ type: "reviewResolved" });
  },

  clearLocalData: () => {
    // Wipe the persisted cache, then reset in-memory state to empty so no
    // account data lingers on the device after an explicit sign-out.
    void useProdStore.persist.clearStorage();
    set({
      tasks: [],
      swapRequests: [],
      completions: 0,
      prompts: initialPrompts,
      categories: [],
      goals: [],
      themes: [],
      mandalaCore: "",
      deletedMandala: [],
      mementoBirthDate: "",
      mementoLifeExpectancy: DEFAULT_LIFE_EXPECTANCY_YEARS,
      mementoCheckedWeeks: [],
      activeTaskId: null,
      timer: initialTimer,
      timerNow: 0,
      sessionsCompleted: 0,
      lastSyncAt: null,
      history: {},
      dailyPlan: null,
      pendingReview: null,
      unsyncedTaskIds: [],
      unsyncedDeletedIds: [],
      unsyncedDeletedSubtaskIds: [],
    });
    // An explicit sign-out also ends any open offline-changes review.
    sendSync({ type: "signedOut" });
  },

  startTimer: () => {
    const now = Date.now();
    set((state) => ({
      timer: timerTransition(state.timer, { type: "start", now }),
      timerNow: now,
    }));
  },

  pauseTimer: () => {
    const now = Date.now();
    set((state) => ({
      timer: timerTransition(state.timer, { type: "pause", now }),
      timerNow: now,
    }));
  },

  resetTimer: () =>
    set((state) => ({ timer: timerTransition(state.timer, { type: "reset" }) })),

  switchMode: (mode) =>
    set((state) => ({
      timer: timerTransition(state.timer, { type: "switch", mode }),
    })),

  tick: (now) => {
    const { timer, timerNow } = get();
    if (isDue(timer, now)) {
      get().completeIfDue(now);
      return;
    }
    // The clock beats faster than once a second; write only when the shown
    // second changes.
    if (secondsLeft(timer, now) !== secondsLeft(timer, timerNow)) {
      set({ timerNow: now });
    }
  },

  // Safe to call from any number of clocks: only a running, due session completes.
  completeIfDue: (now) => {
    if (!isDue(get().timer, now)) return;
    const creditedTaskId =
      get().timer.mode === "focus" ? get().activeTaskId : null;
    set((state) => {
      const completedMode = state.timer.mode;
      const wasFocus = completedMode === "focus";

      const sessionsCompleted = wasFocus
        ? state.sessionsCompleted + 1
        : state.sessionsCompleted;

      // Credit the active task with a pomodoro on a completed focus session.
      const tasks =
        wasFocus && state.activeTaskId
          ? state.tasks.map((task) =>
              task.id === state.activeTaskId
                ? { ...task, pomodorosLogged: task.pomodorosLogged + 1 }
                : task
            )
          : state.tasks;

      const nextMode = getNextMode(completedMode, sessionsCompleted);

      return {
        tasks,
        sessionsCompleted,
        timer: timerTransition(state.timer, {
          type: "complete",
          now,
          nextMode,
        }),
        timerNow: now,
        completions: state.completions + 1,
        // A completed focus session counts toward today's consistency log.
        history: wasFocus
          ? bumpHistory(state.history, "sessions")
          : state.history,
      };
    });
    // Persist the freshly credited pomodoro count for the focused task.
    if (creditedTaskId) queueTaskPush(get, [creditedTaskId]);
  },

  syncEvent: (event) => sendSync(event),

  requestPrompt: (id) =>
    set((state) => ({
      prompts: promptTransition(state.prompts, { type: "request", id }),
    })),

  releasePrompt: (id) =>
    set((state) => ({
      prompts: promptTransition(state.prompts, { type: "release", id }),
    })),
    }),
    {
      name: IS_DEMO ? DEMO_STORAGE_KEY : scopedStorage ? LOCKED : LEGACY,
      version: 1,
      storage: taskStorage(),
      // The first client render must match the server's (seed) render, so we
      // skip automatic rehydration and trigger it manually in CloudSyncProvider
      // after mount — the cloud layer (when configured) then takes over.
      skipHydration: true,
      // Persist only user-authored data; timer + sync flags stay transient.
      partialize: (state) => ({
        tasks: state.tasks,
        categories: state.categories,
        goals: state.goals,
        themes: state.themes,
        mandalaCore: state.mandalaCore,
        mementoBirthDate: state.mementoBirthDate,
        mementoLifeExpectancy: state.mementoLifeExpectancy,
        mementoCheckedWeeks: state.mementoCheckedWeeks,
        activeTaskId: state.activeTaskId,
        history: state.history,
        dailyPlan: state.dailyPlan,
        pendingReview: state.pendingReview,
        // Persist the offline outbox so unsynced work survives a reload/idle and
        // can be recovered on the next reconnect. The review itself is runtime-only.
        unsyncedTaskIds: state.unsyncedTaskIds,
        unsyncedDeletedIds: state.unsyncedDeletedIds,
        unsyncedDeletedSubtaskIds: state.unsyncedDeletedSubtaskIds,
      }),
    }
  )
);

/** Detach before resetting. Expired sessions retain the previous account's
 * outbox on disk, but it cannot hydrate or flush under another identity. */
export function bindWorkspace(accountId: string | null) {
  const store = useProdStore;
  if (!scopedStorage) return;
  if (accountId !== null && accountId === store.getState().accountId) return;
  store.persist.setOptions({ name: LOCKED });
  store.getState().clearLocalData();
  store.setState({
    accountId,
    isHydrated: !accountId,
    localReady: true,
    sync: accountId ? initialSync(true) : { status: "signedOut" },
  });
  if (accountId) {
    store.persist.setOptions({ name: LEGACY + ":" + accountId });
    // JSON/localStorage is synchronous. Do not await network work in auth callbacks.
    void store.persist.rehydrate();
  }
}

// Old installations used one unlabelled key. Only adopt a matching snapshot
// after an account-scoped pull proves a shared, non-sample task identity.
// Unmatched snapshots stay untouched and are never shown to another user.
function recoverLegacyCache(cloud: Task[]) {
  const store = useProdStore;
  const state = store.getState();
  if (!state.accountId || state.tasks.length || state.unsyncedDeletedIds.length) return;
  const raw = localStorage.getItem(LEGACY);
  if (!raw) return;
  try {
    const old = JSON.parse(raw);
    const ids = new Set(cloud.map(t => t.id));
    if (old.version !== 1 || !old.state.tasks.some((t: Task) =>
      /^task-[a-f0-9-]{36}$/i.test(t.id) && ids.has(t.id))) return;
    const scoped = LEGACY + ":" + state.accountId;
    localStorage.setItem(scoped, raw);
    void store.persist.rehydrate();
    if (localStorage.getItem(scoped) === raw) localStorage.removeItem(LEGACY);
  } catch {
    // Keep the original snapshot if a device is out of space or data is invalid.
  }
}

export function pendingTaskChanges(state: ProdState): boolean {
  return state.sync.status === "needsReview" || !!(state.unsyncedTaskIds.length ||
    state.unsyncedDeletedIds.length || state.unsyncedDeletedSubtaskIds.length);
}

/** Replace the live store with the demo workspace. Called once on first entry
 *  into demo mode (when the `cadence-demo` namespace is still empty). */
export function seedDemoData(): void {
  useProdStore.setState({
    tasks: demoTasks,
    categories: demoCategories,
    goals: [],
    themes: [],
    mandalaCore: "",
    deletedMandala: [],
    // Give the fictional maker a birth date so the demo shows the actual
    // life-in-weeks grid rather than the empty birth-date form, with a few
    // recent weeks checked off to exercise all three cell states.
    mementoBirthDate: "1990-06-15",
    mementoLifeExpectancy: DEFAULT_LIFE_EXPECTANCY_YEARS,
    mementoCheckedWeeks: [1878, 1879, 1880, 1886, 1887, 1888, 1889],
    history: {},
    dailyPlan: null,
    pendingReview: null,
    activeTaskId: null,
  });
}
