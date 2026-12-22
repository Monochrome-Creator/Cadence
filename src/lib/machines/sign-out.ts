export type State = { status: "idle" | "confirm" | "syncing" | "leaving" | "failed" };
export type Event =
  | { type: "request" | "cancel" | "synced" | "review" | "failed" }
  | { type: "accept"; pending: boolean };
export const initial: State = { status: "idle" };

export function transition(state: State, event: Event): State {
  switch (event.type) {
    case "request":
      return state.status === "idle" ? { status: "confirm" } : state;
    case "cancel":
      return state.status === "leaving" ? state : initial;
    case "accept":
      return state.status === "confirm" || state.status === "failed"
        ? { status: event.pending ? "syncing" : "leaving" }
        : state;
    case "synced":
      return state.status === "syncing" ? { status: "confirm" } : state;
    case "review":
      return state.status === "syncing" ? initial : state;
    case "failed":
      return state.status === "syncing" || state.status === "leaving" ? { status: "failed" } : state;
  }
}
