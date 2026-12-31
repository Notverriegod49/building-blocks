/**
 * What each agent is doing this moment, for the viewer. Kept in memory only: it
 * is never saved, never reaches a model, and nothing in a run depends on it.
 * The viewer page bundles this file, so it has no imports.
 */
export type ActivityState = "waiting" | "thinking" | "retrying" | "tool";
export interface Activity { state: ActivityState; tool?: string; target?: string; since: string }
/** By agent ID. An agent has one model call at a time. */
export type Activities = ReadonlyMap<string, Activity>;

/** The file, search or command that a tool call is about. Takes a call's input or a tool log entry's detail. */
export function toolTarget(detail: Record<string, unknown> | undefined): string {
  const value = [detail?.query, detail?.path, detail?.command, detail?.name].find(item => typeof item === "string" && item);
  return typeof value === "string" ? value : "";
}
