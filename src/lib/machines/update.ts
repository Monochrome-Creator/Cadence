export type State =
  | { status: "current" }
  | { status: "available"; build: string; message?: string }
  | { status: "later"; build: string }
  | { status: "verifying"; build: string };

export type Event =
  | { type: "checked"; build: string; current: string; manual?: boolean }
  | { type: "later" }
  | { type: "verify" }
  | { type: "interrupted" }
  | { type: "blocked"; message: string };

export const initial: State = { status: "current" };

export function validBuild(value: unknown): value is string {
  return typeof value === "string" && /^[\w.-]{1,128}$/.test(value);
}

export function transition(state: State, event: Event): State {
  switch (event.type) {
    case "checked":
      if (!validBuild(event.build)) return state;
      if (event.build === event.current) return initial;
      // Later silences automatic checks. A manual request can reopen the same release.
      if (
        state.status !== "current" &&
        state.build === event.build &&
        !(event.manual && state.status === "later")
      )
        return state;
      return { status: "available", build: event.build };
    case "interrupted":
      return state.status === "verifying" ? { status: "available", build: state.build } : state;
    case "later":
      return state.status === "available" ? { status: "later", build: state.build } : state;
    case "verify":
      return state.status === "available" ? { status: "verifying", build: state.build } : state;
    case "blocked":
      return state.status === "verifying" || state.status === "available"
        ? { status: "available", build: state.build, message: event.message }
        : state;
  }
}

export function updateBlocker(state: {
  pending: boolean;
  syncing: boolean;
  timer: "idle" | "running" | "paused";
  draft?: string;
  dialog: boolean;
}): string | undefined {
  if (state.draft) return "Finish your " + state.draft + " before updating.";
  if (state.dialog) return "Close the open dialog first.";
  if (state.timer !== "idle") return "Finish or reset the timer first.";
  if (state.pending) return "Sync pending task changes first.";
  if (state.syncing) return "Wait for sync to finish.";
}
