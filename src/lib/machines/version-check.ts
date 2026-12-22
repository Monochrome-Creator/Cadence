import type { State as Notice } from "./update";

export type Release = { build: string; version?: string };

export type State =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "failed" }
  | { status: "confirmed"; release: Release; at: number };

export type Event =
  | { type: "check" }
  | { type: "failed" }
  | { type: "cancel" }
  | { type: "received"; release: Release; at: number };

export const initial: State = { status: "idle" };

export function transition(state: State, event: Event): State {
  switch (event.type) {
    case "check":
      return state.status === "checking" ? state : { status: "checking" };
    case "received":
      return { status: "confirmed", release: event.release, at: event.at };
    case "failed":
      return { status: "failed" };
    case "cancel":
      return initial;
  }
}

export function shortBuild(build: string) {
  return build.slice(-7);
}

export function resultText(state: State, installed: Release, notice: Notice["status"]) {
  if (state.status === "idle") return "";
  if (state.status === "checking") return "Checking for updates…";
  if (state.status === "failed") return "Couldn’t check. Check your connection and try again.";
  if (state.release.build === installed.build) {
    const time = new Date(state.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return "Up to date · Checked " + time;
  }
  const next =
    state.release.version && state.release.version !== installed.version
      ? "Version " + state.release.version
      : "Build " + shortBuild(state.release.build);
  return next + " available." + (notice === "later" ? " Check again to update." : "");
}
