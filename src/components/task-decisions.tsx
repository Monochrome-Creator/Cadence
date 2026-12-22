"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { activeToday, MAX_TODAY_TASKS } from "@/lib/task-lifecycle";
import { usePrompt } from "@/lib/use-prompt";
import { useProdStore } from "@/store/use-prod-store";

export function TaskDialog({
  title,
  onCancel,
  children,
  prompt,
}: {
  title: string;
  onCancel: () => void;
  children: ReactNode;
  prompt: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      data-prompt={prompt}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
      className="fixed inset-0 m-auto max-h-[85dvh] w-[min(26rem,94vw)] overflow-auto rounded-3xl border border-[var(--c-line)] bg-[var(--c-panel)] p-5 text-[var(--c-ink-2)] shadow-xl backdrop:bg-black/35"
    >
      <h2 className="font-heading text-2xl">{title}</h2>
      {children}
    </dialog>
  );
}

export function TodaySwap() {
  const id = useProdStore((s) => s.swapRequests[0]);
  return id ? <SwapChoice key={id} id={id} /> : null;
}

function SwapChoice({ id }: { id: string }) {
  const tasks = useProdStore((s) => s.tasks);
  const resolve = useProdStore((s) => s.resolveTodaySwap);
  const task = tasks.find((t) => t.id === id);
  const eligible = task && !task.isToday && !["Done", "Inbox"].includes(task.status);
  const visible = usePrompt("todaySwap", !!eligible);
  useEffect(() => {
    if (!eligible) resolve(id);
  }, [eligible, id, resolve]);
  if (!eligible || !visible) return null;
  const current = tasks.filter(activeToday);
  const full = current.length >= MAX_TODAY_TASKS;
  return (
    <TaskDialog
      prompt="todaySwap"
      title={full ? "Today is full" : "A place opened up"}
      onCancel={() => resolve(id)}
    >
      <p className="my-3 text-sm wrap-anywhere">
        <strong>{task.title}</strong> is in Workspace.{" "}
        {full ? "Choose a task to move back to Workspace in its place." : "You can add it to Today now."}
      </p>
      <button
        className="mb-2 min-h-11 w-full rounded-xl bg-[var(--c-beige)] p-2 text-sm font-semibold"
        onClick={() => resolve(id)}
      >
        Keep in Workspace
      </button>
      {full ? (
        current.map((t) => (
          <button
            key={t.id}
            className="mt-1 flex min-h-12 w-full items-center justify-between gap-2 rounded-xl border border-[var(--c-line)] px-3 py-2 text-left text-sm hover:bg-[var(--c-beige)]"
            onClick={() => resolve(id, t.id)}
          >
            <span className="wrap-anywhere">{t.title}</span>
            <span className="font-semibold text-[var(--c-accent)]">Swap</span>
          </button>
        ))
      ) : (
        <button
          className="min-h-11 w-full rounded-xl bg-[#914b3c] p-2 text-white"
          onClick={() => resolve(id, id)}
        >
          Add to Today
        </button>
      )}
    </TaskDialog>
  );
}
