// Defer the nested sortable list until the first expansion. Once visited,
// keep its unfinished input mounted when the user folds the card.
export type State = { status: "unopened" } | { status: "open" } | { status: "closed" };
export type Event = { type: "open" } | { type: "close" };
export const initial: State = { status: "unopened" };

export function transition(state: State, event: Event): State {
  if (event.type === "open" && state.status !== "open") return { status: "open" };
  if (event.type === "close" && state.status === "open") return { status: "closed" };
  return state;
}
