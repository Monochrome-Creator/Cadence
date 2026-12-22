"use client";

import { useRef, useState } from "react";
import { useProdStore } from "@/store/use-prod-store";

type TaskEntryProps = {
  placeholder: string;
  onAdd: (title: string) => void;
  onCancel?: () => void;
  buttonText?: string;
  autoFocus?: boolean;
};

/** The browser owns the draft. Only crossing the blank/nonblank boundary
 * needs a React update, and only this field subscribes to it. */
export function TaskEntry({
  placeholder,
  onAdd,
  onCancel,
  buttonText = "Add",
  autoFocus = true,
}: TaskEntryProps) {
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const [canAdd, setCanAdd] = useState(false);

  return (
    <form
      className="flex min-w-0 flex-1 items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const field = input.current;
        if (!field || composing.current) return;
        const title = field.value.trim();
        if (!title) return;
        onAdd(title);
        field.value = "";
        setCanAdd(false);
        field.focus();
      }}
    >
      <input
        ref={input}
        data-task-entry={placeholder}
        autoFocus={autoFocus}
        aria-label={placeholder}
        placeholder={placeholder}
        enterKeyHint="done"
        onChange={(event) => setCanAdd(!!event.target.value.trim())}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return;
          if (event.key === "Escape") onCancel?.();
        }}
        className="h-11 min-w-0 flex-1 rounded-lg bg-transparent px-2 text-base text-[var(--c-ink-2)] placeholder:text-[var(--c-dim)] focus:outline-2 focus:outline-[#a35d4d] md:h-9 md:text-sm"
      />
      <button
        type="submit"
        disabled={!canAdd}
        className="h-11 shrink-0 rounded-lg bg-[#a35d4d] px-4 text-sm font-medium text-white hover:bg-[#8f4f41] disabled:opacity-40 md:h-9"
      >
        {buttonText}
      </button>
    </form>
  );
}

export function InboxEntry({ onAdded }: { onAdded?: () => void }) {
  const addTask = useProdStore((state) => state.addTask);
  return (
    <TaskEntry
      placeholder={onAdded ? "Add to inbox…" : "What's on your mind?"}
      autoFocus={!onAdded}
      onAdd={(title) => {
        addTask({ title, status: "Inbox", priority: "Medium", deadline: "", pomodorosLogged: 0 });
        onAdded?.();
      }}
    />
  );
}
