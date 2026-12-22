"use client";

import { memo, useMemo, useRef, useState } from "react";
import { FolderInput, Inbox as InboxIcon, Plus, Trash2 } from "lucide-react";

import { useProdStore, type Task } from "@/store/use-prod-store";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { InboxEntry } from "@/components/task-entry";
import { cn } from "@/lib/utils";

/**
 * Frictionless Inbox — a brain-dump holding pen. New items are captured with a
 * single text input and nothing else: no due date, priority, or micro-tasks.
 * They land with status "Inbox" and stay off the board and dashboard until the
 * user triages them: picking a category from each row's dropdown both files it
 * under that board column and flips its status to "Not Started", dispatching it
 * onto the board (and syncing the change to Supabase).
 */
export default function InboxPage() {
  // Select the stable `tasks` reference and derive the filtered list with
  // useMemo. Filtering *inside* the selector would return a fresh array on
  // every render, which Zustand v5's useSyncExternalStore reads as a changed
  // snapshot — an infinite render loop (React error #185).
  const tasks = useProdStore((state) => state.tasks);
  const inboxTasks = useMemo(
    () => tasks.filter((task) => task.status === "Inbox"),
    [tasks]
  );

  return (
    <div className="px-5 py-7 md:px-8 md:py-10">
      <div className="mx-auto flex max-w-2xl flex-col gap-6">
        {/* Header */}
        <header>
          <div className="flex items-center gap-3">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-[#e9e6f0] text-[#6a5b88]">
              <InboxIcon className="size-5" />
            </span>
            <div className="min-w-0">
              <h1 className="font-heading text-3xl font-semibold tracking-tight text-[var(--c-ink-2)] md:text-[34px]">
                Inbox
              </h1>
              <p className="mt-1 text-[15px] text-[var(--c-ink-3)]">
                Capture anything now, organise it later.
              </p>
            </div>
          </div>
        </header>

        <div className="flex items-center gap-2 rounded-2xl border border-[var(--c-line)] bg-[var(--c-panel)] px-3 py-2 shadow-sm">
          <Plus className="size-5 shrink-0 text-[var(--c-dim)]" />
          <InboxEntry />
        </div>

        <p className="-mt-2 hidden md:block text-[12.5px] text-[var(--c-dim)]">
          Tip: press{" "}
          <kbd className="rounded-md border border-[var(--c-line)] bg-[var(--c-beige)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--c-ink-3)]">
            ⌘K
          </kbd>{" "}
          anywhere to quick-add to your inbox.
        </p>

        {/* Holding pen */}
        {inboxTasks.length > 0 ? (
          <div className="flex flex-col gap-2.5">
            {inboxTasks.map((task) => (
              <InboxRow key={task.id} task={task} />
            ))}
          </div>
        ) : (
          <div className="rounded-2xl border border-dashed border-[var(--c-line-strong)] bg-[var(--c-panel-soft)] py-14 text-center text-sm text-[var(--c-dim)]">
            Your inbox is clear. Jot down whatever&rsquo;s on your mind above.
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * A single captured item: inline-editable title + a "triage" category dropdown
 * that dispatches the task to the board, plus a delete action. Selecting a
 * category sets both `category` and `status: "Not Started"` in one update so the
 * task leaves the Inbox and lands in the chosen board column.
 */
const InboxRow = memo(function InboxRow({ task }: { task: Task }) {
  const updateTask = useProdStore((state) => state.updateTask);
  const deleteTask = useProdStore((state) => state.deleteTask);
  const categories = useProdStore((state) => state.categories);

  const [draft, setDraft] = useState<string | null>(null);
  const title = draft ?? task.title;
  const cancelled = useRef(false);

  const commit = () => {
    const trimmed = title.trim();
    if (!cancelled.current && trimmed && trimmed !== task.title) {
      updateTask(task.id, { title: trimmed });
    }
    cancelled.current = false;
    setDraft(null);
  };

  const triage = (category: string | null) => {
    // Guard against empty/stale values (e.g. a category deleted on another
    // device after this list rendered) — never silently file the task.
    if (!category?.trim() || !categories.includes(category)) return;
    const trimmedTitle = title.trim();
    updateTask(task.id, {
      // Persist any pending title edit alongside the dispatch.
      title: trimmedTitle || task.title,
      category,
      status: "Not Started",
    });
  };

  return (
    <div className="flex items-center gap-2 rounded-2xl border border-[var(--c-line)] bg-[var(--c-panel)] px-4 py-3 shadow-[0_1px_3px_rgba(74,64,54,0.04)] transition-shadow hover:shadow-[0_4px_14px_rgba(74,64,54,0.06)]">
      <input
        value={title}
        aria-label="Inbox task title"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") {
            cancelled.current = true;
            e.currentTarget.blur();
          }
        }}
        className="min-w-0 flex-1 rounded bg-transparent text-base text-[var(--c-ink-2)] focus:outline-2 focus:outline-[#a35d4d] md:text-[15px]"
      />

      {/* Triage dropdown — choosing a category dispatches the task to the
          board. The "File to…" label stays visible on mobile too, so picking a
          destination is an obvious, deliberate step (nothing defaults to
          General). */}
      <Select value="" onValueChange={triage}>
        <SelectTrigger
          aria-label="File under a board category"
          title="File under a board category"
          className={cn(
            "h-10 w-auto shrink-0 gap-1.5 rounded-xl border-0 bg-[var(--c-beige)] px-3 text-[13px] font-medium text-[var(--c-ink-3)] shadow-none transition-colors hover:bg-[var(--c-beige-2)] hover:text-[#a35d4d] sm:h-9 sm:text-[12.5px]",
            "[&>svg:last-child]:opacity-60"
          )}
        >
          <FolderInput className="size-3.5 shrink-0" />
          <SelectValue placeholder="File to…" />
        </SelectTrigger>
        <SelectContent align="end">
          {categories.filter((category) => category.trim()).map((category) => (
            <SelectItem key={category} value={category}>
              {category}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <button
        type="button"
        onClick={() => deleteTask(task.id)}
        title="Delete"
        aria-label="Delete"
        className="flex size-11 shrink-0 items-center justify-center rounded-full text-[var(--c-dim)] transition-colors md:size-8 hover:bg-[#f6e0e0] hover:text-[#9b3b3b]"
      >
        <Trash2 className="size-4" />
      </button>
    </div>
  );
});
