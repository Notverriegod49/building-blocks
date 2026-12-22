import { SaxesParser } from "saxes";
import { z } from "zod";
import { redactSecrets } from "../security.js";
import type { SuiteCounts, SuiteReport } from "../types.js";

const count = z.int().nonnegative();
const summary = z.strictObject({
  passed: count, failures: count, skipped: count, failing_tests: z.array(z.string()).optional(),
});

function junit(text: string): SuiteCounts {
  // Count actual testcases, never aggregate suite attributes (nested suites double count).
  const counts = { passed: 0, failures: 0, skipped: 0, failing_tests: [] as string[] };
  const parser = new SaxesParser();
  const stack: string[] = [];
  let name = "";
  let outcome: "passed" | "failures" | "skipped" = "passed";
  function invalid(): never { throw new Error("Malformed JUnit report."); }
  parser.on("error", invalid);
  // Without a DTD only XML's own escapes (such as &amp;) can resolve. The parser never expands others.
  parser.on("doctype", () => { throw new Error("JUnit reports cannot declare a DTD."); });
  parser.on("opentag", tag => {
    const parent = stack.at(-1);
    if (!parent && !["testsuites", "testsuite"].includes(tag.name)) invalid();
    if (tag.name === "testcase") {
      if (!["testsuites", "testsuite"].includes(parent!) || name || !tag.attributes.name?.trim()) invalid();
      name = tag.attributes.name;
      outcome = "passed";
    } else if (["failure", "error", "skipped"].includes(tag.name)) {
      if (parent !== "testcase") invalid();
      // Some reporters list several failures for one test. Any failure wins.
      if (outcome !== "failures") outcome = tag.name === "skipped" ? "skipped" : "failures";
    } else if (parent === "testcase" && !["system-out", "system-err", "properties"].includes(tag.name)) invalid();
    stack.push(tag.name);
  });
  parser.on("closetag", tag => {
    stack.pop();
    if (tag.name !== "testcase") return;
    counts[outcome]++;
    if (outcome === "failures" && counts.failing_tests.length < 5) counts.failing_tests.push(name);
    name = "";
  });
  parser.write(text).close();
  return counts;
}

export function evaluateSuite(text: string, report: SuiteReport) {
  let suite: SuiteCounts;
  if (report.format === "junit") suite = junit(text);
  else {
    try {
      const data = summary.parse(JSON.parse(text));
      suite = { ...data, failing_tests: data.failing_tests ?? [] };
      if (suite.failing_tests.length > suite.failures) throw new Error();
    } catch { throw new Error("Malformed JSON test summary."); }
  }
  suite.failing_tests = suite.failing_tests.slice(0, 5).map(n => redactSecrets(n).slice(0, 160));
  const { passed, failures, skipped } = suite;
  const problem = !passed && !failures && !skipped ? "Report contains zero tests."
    : passed < report.min_passed ? `Passed ${passed}, minimum ${report.min_passed}.`
    : failures > (report.max_failures ?? 0) ? `Failures ${failures}, maximum ${report.max_failures ?? 0}.`
    : report.max_skipped !== undefined && skipped > report.max_skipped ? `Skipped ${skipped}, maximum ${report.max_skipped}.`
    : undefined;
  return { suite, problem };
}
