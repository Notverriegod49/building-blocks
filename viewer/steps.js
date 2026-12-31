// Words for what agents do with their tools, in every view.
const VERBS = {
  fs_read: ["Reading", "Read"],
  fs_write: ["Editing", "Edited"],
  fs_list: ["Listing", "Listed"],
  fs_search: ["Searching for", "Searched for"],
  run_command: ["Running", "Ran"],
  artifact_read: ["Reading earlier work", "Read earlier work"],
};
export function toolStep(tool, target, past) {
  const verb = Object.hasOwn(VERBS, tool) ? VERBS[tool][past ? 1 : 0] : `${past ? "Used" : "Using"} ${String(tool).replaceAll("_", " ")}`;
  return target ? `${verb} ${target}` : verb;
}
/** Text for a finished call in the tool log. */
export const loggedStep = ({ tool, detail }) => toolStep(tool, detail?.query || detail?.path || detail?.command, true);
/** What an agent does right now, or the last thing it did if the record can't tell. Empty if that adds nothing to its assignment. */
export function liveStep(w) {
  const after = w?.steps ? ` after ${w.steps} step${w.steps === 1 ? "" : "s"}` : "";
  switch (w?.state) {
    case "tool": return toolStep(w.tool, w.target);
    case "waiting": return "Waiting for a free model slot";
    case "retrying": return "Waiting to try again";
    case "thinking": return after && "Thinking" + after;
    default: return w?.tool ? toolStep(w.tool, w.target, true) : "";
  }
}
