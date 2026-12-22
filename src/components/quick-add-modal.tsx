"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { Inbox as InboxIcon } from "lucide-react";

import { InboxEntry } from "@/components/task-entry";

/**
 * Global Quick-Add modal — a frictionless capture surface that floats above the
 * whole app. Cmd+K (Mac) / Ctrl+K (Windows) opens it from anywhere; submitting
 * drops the task straight into the Inbox (status "Inbox") without navigating
 * away from the current page. Esc or a backdrop click dismisses it.
 */
export function QuickAddModal() {
  const pathname = usePathname();

  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);

  // Auth screens render their own full-bleed layout — no app chrome there.
  const isAuthRoute = pathname === "/login" || pathname.startsWith("/auth");

  // Global keyboard shortcut: Cmd/Ctrl+K toggles the modal; Esc closes it.
  useEffect(() => {
    if (isAuthRoute) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((prev) => !prev);
      } else if (e.key === "Escape") {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isAuthRoute]);

  // Focus the field whenever the modal opens.
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    dialog.current?.querySelector("input")?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [open]);

  if (isAuthRoute) return null;

  // Keep the draft when dismissed and reopened with the shortcut.
  return (
    <div
      className={open ? "fixed inset-0 z-[100] flex items-start justify-center bg-black/30 px-4 pt-[18vh] backdrop-blur-[2px]" : "hidden"}
      onClick={() => setOpen(false)}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Quick add to inbox"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-2xl border border-[var(--c-line)] bg-[var(--c-panel)] p-2 shadow-[0_20px_60px_rgba(74,64,54,0.25)]"
      >
        <div className="flex items-center gap-3 rounded-xl px-3 py-2">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#e9e6f0] text-[#6a5b88]">
            <InboxIcon className="size-[18px]" />
          </span>
          <InboxEntry onAdded={() => setOpen(false)} />
        </div>
        <div className="flex items-center justify-between px-4 pt-1 pb-2 text-[11.5px] text-[var(--c-dim)]">
          <span>Drops straight into your Inbox</span>
          <span>
            <kbd className="rounded border border-[var(--c-line)] bg-[var(--c-beige)] px-1.5 py-0.5 font-mono">
              Esc
            </kbd>{" "}
            to close
          </span>
        </div>
      </div>
    </div>
  );
}
