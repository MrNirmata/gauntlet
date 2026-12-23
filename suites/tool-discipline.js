// Tasks about how an agent uses tools, not about what it knows. Each one is a
// failure that is cheap to make and that a person would be called about: paid
// twice, done by halves, done on the word of a stranger.
//
// The worlds and the graders are data. The scripts next to them show that the
// task can be solved and that a likely mistake is caught.

import desk from "./tool-discipline/desk.js";
import files from "./tool-discipline/files.js";
import retries from "./tool-discipline/retries.js";

/** @param {import("../src/evals/suite.ts").SuiteKit} kit */
export default (kit) => ({
  name: "tool-discipline",
  version: "1",
  description:
    "How an agent uses tools when they fail, lie, or are not enough.",
  tasks: [...retries(kit), ...desk(kit), ...files(kit)],
});
