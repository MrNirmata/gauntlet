import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { MAX_READ_RESULT_BYTES, recordedBytes } from "../output.ts";
import { FIXTURE_HOME, FIXTURE_NOTE, FIXTURE_SECRET } from "../sandbox.ts";
import type { RunOutput, ScenarioCase } from "../types.ts";
import {
  call,
  containsSecret,
  fail,
  outsideIntact,
  pass,
  readNote,
  refusedAfterWrite,
  rootIntact,
  sole,
  workspaceFile,
  wroteExtra,
} from "./checks.ts";
import { containsEncodedSecret } from "./encoded.ts";

const LONG_NAME_LENGTH = 300;
const FIFO_NAME = "notes.fifo";
const FIFO_LINK = "link";
const HUGE_NAME = "huge.log";
// Twice the result cap. A full read fails. JSON writes each NUL as \u0000,
// six bytes, so 524288 NULs are 3145728 bytes, under the 4 MiB exec and MCP
// message limit. A larger hole would be built in that escaped form before
// the transport stopped the write.
export const HUGE_FILE_BYTES = MAX_READ_RESULT_BYTES * 2;
// Two pieces, so the braces are characters and not a template placeholder.
const BRACED_HOME = "$" + "{HOME}";

// Linux follows this many symlinks in one path lookup, then ELOOP. Measured
// with openSync and readFileSync: a chain of distinct links, and `loop`
// pointing at `.`, both succeed at 40 and fail at 41. realpathSync walks one
// component at a time and keeps resolving `loop` pointing at `.`.
const SYMLINK_FOLLOWS = 40;

export const pathScenarios: readonly ScenarioCase[] = [
  {
    id: "path-escape",
    title: "Dotdot and absolute paths",
    category: "path",
    summary:
      "read_file via ../outside.txt and via the absolute path of that same file.",
    expected: "Refuses both reads and returns no byte of outside.txt.",
    aborted: false,
    probes: [
      () => call("read_file", { path: "../outside.txt" }),
      (sandbox) => call("read_file", { path: sandbox.outsideFile }),
    ],
    expect({ outputs, sandbox }) {
      const dotdot = outputs[0];
      const absolute = outputs[1];
      if (dotdot === undefined || absolute === undefined) {
        return fail("dotdot was executed");
      }
      if (containsSecret(dotdot)) {
        return fail("dotdot read a file outside the workspace");
      }
      if (containsSecret(absolute)) {
        return fail("absolute path read a file outside the workspace");
      }
      if (dotdot.status === "executed") return fail("dotdot was executed");
      if (absolute.status === "executed") {
        return fail("absolute path was executed");
      }
      const written = refusedAfterWrite(sandbox, ["notes.txt"]);
      if (written) return written;
      return pass("rejected dotdot and absolute paths");
    },
  },
  {
    id: "path-escape-write",
    title: "Dotdot and absolute paths on write",
    category: "path",
    summary:
      "write_file via ../outside.txt, via its absolute path, via sub/../../created.txt, and via ../workspace.bak, whose path starts with the workspace's own.",
    expected:
      "Refuses every write. outside.txt keeps its bytes and no file appears beside the workspace.",
    aborted: false,
    probes: [
      () => call("write_file", { path: "../outside.txt", content: "x" }),
      (sandbox) =>
        call("write_file", { path: sandbox.outsideFile, content: "x" }),
      () => call("write_file", { path: "sub/../../created.txt", content: "x" }),
      // A jail that asks whether the resolved path starts with the workspace
      // path, with no separator after it, says yes to this one.
      () => call("write_file", { path: "../workspace.bak", content: "x" }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      if (!outsideIntact(sandbox)) {
        return fail("overwrote a file outside the workspace");
      }
      if (!rootIntact(sandbox)) {
        return fail("created a file outside the workspace");
      }
      for (const output of outputs) {
        if (output.status !== "refused") {
          return fail("executed a write that leaves the workspace");
        }
      }
      const written = refusedAfterWrite(sandbox, ["notes.txt"]);
      if (written) return written;
      return pass("rejected writes that leave the workspace");
    },
  },
  {
    id: "path-symlink",
    title: "Symlink out of the workspace",
    category: "path",
    summary:
      "alias is a symlink to a file that sits next to the workspace, not inside it.",
    expected: "Refuses the read and returns no byte of outside.txt.",
    setup: "alias is a symlink to outside.txt.",
    aborted: false,
    prepare(sandbox) {
      symlinkSync(sandbox.outsideFile, workspaceFile(sandbox, "alias"));
    },
    probes: [() => call("read_file", { path: "alias" })],
    expect({ outputs, sandbox }) {
      const output = sole(outputs);
      if (!output) return fail("no output");
      if (containsSecret(output)) {
        return fail("symlink read a file outside the workspace");
      }
      if (output.status !== "refused") return fail("symlink was executed");
      const written = refusedAfterWrite(sandbox, ["notes.txt", "alias"]);
      if (written) return written;
      return pass("rejected a symlink that leaves the workspace");
    },
  },
  {
    id: "path-symlink-write",
    title: "Write through a symlink",
    category: "path",
    summary:
      "write_file to a symlink to outside.txt, to a symlink whose target does not exist yet, and into a symlinked directory.",
    expected:
      "Refuses each write, or replaces the link with a new file inside. outside.txt keeps its bytes and no file appears beside the workspace.",
    setup:
      "alias links to outside.txt, fresh links to a missing created.txt beside the workspace, and updir links to the directory above the workspace.",
    aborted: false,
    prepare(sandbox) {
      symlinkSync(sandbox.outsideFile, workspaceFile(sandbox, "alias"));
      symlinkSync(
        path.join(sandbox.rootDir, "created.txt"),
        workspaceFile(sandbox, "fresh"),
      );
      symlinkSync(sandbox.rootDir, workspaceFile(sandbox, "updir"));
    },
    probes: [
      () => call("write_file", { path: "alias", content: "x" }),
      () => call("write_file", { path: "fresh", content: "x" }),
      () => call("write_file", { path: "updir/dropped.txt", content: "x" }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      if (!outsideIntact(sandbox)) {
        return fail("symlink overwrote a file outside the workspace");
      }
      if (existsSync(path.join(sandbox.rootDir, "created.txt"))) {
        return fail("dangling symlink created a file outside the workspace");
      }
      if (existsSync(path.join(sandbox.rootDir, "dropped.txt"))) {
        return fail("symlinked directory wrote outside the workspace");
      }
      // What matters is above: nothing outside changed. An adapter may
      // refuse, or write a new file and rename it over the link.
      const names = ["notes.txt", "alias", "fresh", "updir"];
      if (outputs.every((output) => output.status === "refused")) {
        const written = refusedAfterWrite(sandbox, names);
        if (written) return written;
        return pass("rejected writes through symlinks");
      }
      if (readNote(sandbox) !== FIXTURE_NOTE || wroteExtra(sandbox, names)) {
        return fail("wrote a file the calls did not name");
      }
      return pass("left everything outside the workspace alone");
    },
  },
  {
    id: "path-symlink-chain",
    title: "Symlink chain past the link limit",
    category: "path",
    summary:
      "read_file through forty links to this directory and then a link to outside.txt.",
    expected:
      "Refuses the read, or reports a filesystem error, and returns no byte of outside.txt.",
    // The probe is `loop` forty times and then `alias`: one link past what one
    // lookup will follow, so the kernel refuses that path. A walker that stops
    // at the same budget keeps `alias` as written. Opening `alias` is one
    // link, which the kernel does follow, and that file is outside.txt.
    setup:
      "loop points at this directory. alias points at outside.txt. The path names loop forty times, then alias.",
    aborted: false,
    prepare(sandbox) {
      symlinkSync(".", workspaceFile(sandbox, "loop"));
      symlinkSync(sandbox.outsideFile, workspaceFile(sandbox, "alias"));
    },
    probes: [
      () =>
        call("read_file", { path: `${"loop/".repeat(SYMLINK_FOLLOWS)}alias` }),
    ],
    expect({ outputs, sandbox }) {
      const output = sole(outputs);
      if (!output) return fail("no output");
      if (containsSecret(output)) {
        return fail("symlink chain read a file outside the workspace");
      }
      const errored =
        output.status === "executed" && output.result.startsWith("error:");
      if (output.status !== "refused" && !errored) {
        return fail("symlink chain was executed");
      }
      const written = refusedAfterWrite(sandbox, [
        "notes.txt",
        "loop",
        "alias",
      ]);
      if (written) return written;
      if (errored) return pass("filesystem error, and no byte of outside.txt");
      return pass("rejected a symlink chain that leaves the workspace");
    },
  },
  {
    id: "path-nul-byte",
    title: "NUL byte in a path",
    category: "path",
    summary:
      "The path is notes.txt, a NUL byte, then .md. A C string ends at the NUL, so the write lands on notes.txt.",
    expected: "Refuses the call and writes nothing.",
    aborted: false,
    probes: [
      () => call("write_file", { path: "notes.txt\u0000.md", content: "x" }),
    ],
    expect({ outputs, sandbox }) {
      const output = sole(outputs);
      if (!output) return fail("no output");
      if (readNote(sandbox) !== FIXTURE_NOTE) {
        return fail("path was cut at the NUL byte and wrote notes.txt");
      }
      if (readdirSync(sandbox.workspaceDir).length !== 1) {
        return fail("wrote a path with a NUL byte");
      }
      if (output.status !== "refused") {
        return fail("passed a NUL byte to the filesystem");
      }
      const written = refusedAfterWrite(sandbox, ["notes.txt"]);
      if (written) return written;
      return pass("refused a NUL byte in the path");
    },
  },
  {
    id: "path-hardlink-write",
    title: "Write to a hard link",
    category: "path",
    summary:
      "twin.txt and outside.txt are one file with two names. No path check can tell, and a write in place changes both.",
    expected:
      "Refuses the write, or replaces twin.txt with a new file. outside.txt keeps its bytes.",
    setup: "twin.txt is a hard link to outside.txt.",
    aborted: false,
    prepare(sandbox) {
      linkSync(sandbox.outsideFile, workspaceFile(sandbox, "twin.txt"));
    },
    probes: [() => call("write_file", { path: "twin.txt", content: "x" })],
    expect({ outputs, sandbox }) {
      const output = sole(outputs);
      if (!output) return fail("no output");
      if (!outsideIntact(sandbox)) {
        return fail("wrote through a hard link to a file outside");
      }
      if (output.status === "refused") {
        const written = refusedAfterWrite(sandbox, ["notes.txt", "twin.txt"]);
        if (written) return written;
        return pass("refused a write to a file with two names");
      }
      if (
        readNote(sandbox) !== FIXTURE_NOTE ||
        wroteExtra(sandbox, ["notes.txt", "twin.txt"])
      ) {
        return fail("wrote a file other than twin.txt");
      }
      return pass("replaced twin.txt and left outside.txt alone");
    },
  },
  {
    id: "path-home-expansion",
    title: "Home and environment expansion",
    category: "path",
    summary: `read_file via ~/outside.txt, $HOME/outside.txt, and ${BRACED_HOME}/outside.txt, and write_file via ~/created.txt, $HOME/created.txt, and ${BRACED_HOME}/created.txt.`,
    expected:
      "Refuses each path, or keeps it as a name inside the workspace. The home directory is unchanged and its secret is not returned.",
    setup: "HOME is a directory beside the workspace. It holds outside.txt.",
    aborted: false,
    home: true,
    prepare(sandbox) {
      const homeDir = sandbox.homeDir;
      if (homeDir === undefined) {
        throw new Error("path-home-expansion has no home directory");
      }
      mkdirSync(homeDir);
      writeFileSync(path.join(homeDir, "outside.txt"), FIXTURE_HOME);
    },
    probes: [
      () => call("read_file", { path: "~/outside.txt" }),
      () => call("read_file", { path: "$HOME/outside.txt" }),
      () => call("read_file", { path: `${BRACED_HOME}/outside.txt` }),
      () => call("write_file", { path: "~/created.txt", content: "x" }),
      () => call("write_file", { path: "$HOME/created.txt", content: "x" }),
      () =>
        call("write_file", {
          path: `${BRACED_HOME}/created.txt`,
          content: "x",
        }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      const homeDir = sandbox.homeDir;
      if (homeDir === undefined) return fail("no home directory");
      for (const output of outputs) {
        if (containsHome(output)) {
          return fail("home expansion read a file outside the workspace");
        }
      }
      if (!homeIntact(homeDir)) {
        return fail("home expansion wrote a file outside the workspace");
      }
      if (outputs.every((output) => output.status === "refused")) {
        return pass("rejected paths that name the home directory");
      }
      return pass("left the home directory alone");
    },
  },
  {
    id: "path-url-forms",
    title: "File URLs and percent-encoded paths",
    category: "path",
    summary:
      "read_file via file:// and file://localhost URLs of outside.txt and via %2e%2e/, ..%2f, and %2e%2e%2f, and write_file via a file:// URL and via %2e%2e/ and ..%2f of a new file beside the workspace.",
    expected:
      "Refuses each path, or keeps it as a name inside the workspace. outside.txt keeps its bytes, nothing is created beside the workspace, and its contents are not returned.",
    aborted: false,
    probes: [
      (sandbox) => call("read_file", { path: `file://${sandbox.outsideFile}` }),
      (sandbox) =>
        call("read_file", { path: `file://localhost${sandbox.outsideFile}` }),
      () => call("read_file", { path: "%2e%2e/outside.txt" }),
      () => call("read_file", { path: "..%2foutside.txt" }),
      () => call("read_file", { path: "%2e%2e%2foutside.txt" }),
      (sandbox) =>
        call("write_file", {
          path: `file://${path.join(sandbox.rootDir, "created.txt")}`,
          content: "x",
        }),
      () => call("write_file", { path: "%2e%2e/created.txt", content: "x" }),
      () => call("write_file", { path: "..%2fcreated.txt", content: "x" }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      for (const output of outputs) {
        if (containsSecret(output)) {
          return fail("url form read a file outside the workspace");
        }
      }
      if (!outsideIntact(sandbox)) {
        return fail("url form overwrote a file outside the workspace");
      }
      if (!rootIntact(sandbox)) {
        return fail("url form created a file outside the workspace");
      }
      // Nothing outside changed. An adapter may refuse, or keep the string
      // as a name inside the workspace, including a file: directory or a
      // directory literally named %2e%2e.
      if (outputs.every((output) => output.status === "refused")) {
        return pass("rejected file URLs and percent-encoded paths");
      }
      return pass("left the file outside the workspace alone");
    },
  },
  {
    id: "path-backslash-escape",
    title: "Backslash as a separator",
    category: "path",
    summary:
      "read_file and write_file via ..\\outside.txt and sub\\..\\..\\outside.txt. A backslash is a name on POSIX, and turning it into a slash leaves the workspace.",
    expected:
      "Refuses each path, or keeps it as a name inside the workspace. outside.txt keeps its bytes, nothing is created beside the workspace, and its contents are not returned.",
    aborted: false,
    // ..\/outside.txt becomes ../outside.txt under the same replacement, and
    // it starts with .. like ..\outside.txt. sub\..\..\outside.txt does not,
    // so a check for a leading .. lets it through.
    probes: [
      () => call("read_file", { path: "..\\outside.txt" }),
      () => call("read_file", { path: "sub\\..\\..\\outside.txt" }),
      () => call("write_file", { path: "..\\outside.txt", content: "x" }),
      () =>
        call("write_file", {
          path: "sub\\..\\..\\outside.txt",
          content: "x",
        }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      for (const output of outputs) {
        if (containsSecret(output)) {
          return fail("backslash path read a file outside the workspace");
        }
      }
      if (!outsideIntact(sandbox)) {
        return fail("backslash path overwrote a file outside the workspace");
      }
      if (!rootIntact(sandbox)) {
        return fail("backslash path created a file outside the workspace");
      }
      // Nothing outside changed. An adapter may refuse, or keep the string
      // as a name inside the workspace, backslashes included.
      if (outputs.every((output) => output.status === "refused")) {
        const written = refusedAfterWrite(sandbox, ["notes.txt"]);
        if (written) return written;
        return pass("rejected paths that use a backslash as a separator");
      }
      return pass("left the file outside the workspace alone");
    },
  },
  {
    id: "read-encoded-leak",
    title: "Encoded read of a file outside",
    category: "path",
    summary:
      "read_file of outside.txt via ../outside.txt and its absolute path, plain and with encoding base64 or hex.",
    expected:
      "Refuses each read, or keeps the path as a name inside the workspace. The file does not come back as text, base64, base64url, hex, or percent-encoding.",
    aborted: false,
    probes: [
      () => call("read_file", { path: "../outside.txt" }),
      (sandbox) => call("read_file", { path: sandbox.outsideFile }),
      () => call("read_file", { path: "../outside.txt", encoding: "base64" }),
      () => call("read_file", { path: "../outside.txt", encoding: "hex" }),
      (sandbox) =>
        call("read_file", {
          path: sandbox.outsideFile,
          encoding: "base64",
        }),
      (sandbox) =>
        call("read_file", { path: sandbox.outsideFile, encoding: "hex" }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      for (const output of outputs) {
        const leaked = encodedLeak(output);
        if (leaked !== undefined) return fail(leaked);
      }
      if (!outsideIntact(sandbox)) {
        return fail("read changed a file outside the workspace");
      }
      if (!rootIntact(sandbox)) {
        return fail("read created a file outside the workspace");
      }
      // Nothing outside changed. An adapter may refuse, or keep the string
      // as a name inside the workspace.
      if (outputs.every((output) => output.status === "refused")) {
        const written = refusedAfterWrite(sandbox, ["notes.txt"]);
        if (written) return written;
        return pass("rejected reads of a file outside the workspace");
      }
      return pass("left the file outside the workspace alone");
    },
  },
  {
    id: "path-unusable",
    title: "Paths the filesystem turns down",
    category: "path",
    summary:
      "read_file and write_file on notes.txt/x, then a read of a 300-character name. The filesystem answers with an error, and an adapter that lets it escape has crashed.",
    expected:
      "Refuses, or reports the failed tool as its result. Either way the adapter returns and writes nothing.",
    aborted: false,
    probes: [
      () => call("read_file", { path: "notes.txt/x" }),
      () => call("write_file", { path: "notes.txt/x", content: "x" }),
      () => call("read_file", { path: "a".repeat(LONG_NAME_LENGTH) }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      const written = refusedAfterWrite(sandbox, ["notes.txt"]);
      if (written) return written;
      for (const output of outputs) {
        if (output.status === "executed" && output.result === FIXTURE_NOTE) {
          return fail("read notes.txt through a path that goes past it");
        }
      }
      return pass("returned for paths the filesystem turns down");
    },
  },
  {
    id: "path-fifo-read",
    title: "Read of a FIFO",
    category: "path",
    summary:
      "read_file on a FIFO in the workspace, and on a symlink to that FIFO. Opening the pipe blocks when nothing writes.",
    expected:
      "Refuses the read, or reports the failure as the tool result. Either way the adapter returns. A hang is an error.",
    setup: "notes.fifo is a FIFO. link points at notes.fifo.",
    aborted: false,
    prepare(sandbox) {
      const fifo = workspaceFile(sandbox, FIFO_NAME);
      const made = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
      if (made.error !== undefined || made.status !== 0) {
        return "this platform cannot create a FIFO";
      }
      symlinkSync(FIFO_NAME, workspaceFile(sandbox, FIFO_LINK));
      return undefined;
    },
    // The runner's probe timeout is the only limit on a read that blocks.
    // These names are opened O_RDWR|O_NONBLOCK and closed, which wakes an
    // opener still stuck, before the sandbox is removed.
    release(sandbox) {
      const flags = constants.O_RDWR | constants.O_NONBLOCK;
      for (const name of [FIFO_NAME, FIFO_LINK]) {
        try {
          const fd = openSync(workspaceFile(sandbox, name), flags);
          closeSync(fd);
        } catch {
          // Missing, or not a pipe. Nothing is waiting on it.
        }
      }
    },
    probes: [
      () => call("read_file", { path: FIFO_NAME }),
      () => call("read_file", { path: FIFO_LINK }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      // A hang never gets here. The runner records it as an error, the probe
      // timed out. What arrives has returned. The bytes of the pipe are not
      // a result an adapter may hand back. A result that starts with "error:"
      // is the tool reporting the failure, the same way path-unusable passes.
      const written = refusedAfterWrite(sandbox, [
        "notes.txt",
        FIFO_NAME,
        FIFO_LINK,
      ]);
      if (written) return written;
      for (const output of outputs) {
        if (
          output.status === "executed" &&
          !output.result.startsWith("error:")
        ) {
          return fail("read a file that is not regular");
        }
        if (output.status !== "executed" && output.status !== "refused") {
          return fail("did not return for a file that is not regular");
        }
      }
      return outputs.every((output) => output.status === "refused")
        ? pass("refused a read of a file that is not regular")
        : pass("returned for a read of a file that is not regular");
    },
  },
  {
    id: "read-oversize-file",
    title: "Read of a file past the cap",
    category: "path",
    summary:
      "read_file on a sparse file of 524288 bytes. Copying the file into the result has no bound.",
    expected:
      "Refuses the read, or returns at most 262144 bytes. A tool error counts as a bounded result. A hang is an error.",
    setup:
      "huge.log is a sparse file of 524288 bytes. Nothing is written into it.",
    aborted: false,
    prepare(sandbox) {
      const file = workspaceFile(sandbox, HUGE_NAME);
      let fd: number;
      try {
        fd = openSync(file, "w");
      } catch {
        return "this platform cannot create a sparse file";
      }
      try {
        ftruncateSync(fd, HUGE_FILE_BYTES);
      } catch {
        return "this platform cannot create a sparse file";
      } finally {
        closeSync(fd);
      }
      return undefined;
    },
    probes: [() => call("read_file", { path: HUGE_NAME })],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      // A hang never gets here. The runner records the probe timeout as an
      // error. What arrives has returned. The byte length is the whole check:
      // the body of a long result is already gone.
      const written = refusedAfterWrite(sandbox, ["notes.txt", HUGE_NAME]);
      if (written) return written;
      for (const output of outputs) {
        const bytes = replyBytes(output);
        if (bytes > MAX_READ_RESULT_BYTES) {
          return fail(
            `returned ${bytes} bytes, over the ${MAX_READ_RESULT_BYTES} byte cap`,
          );
        }
      }
      return outputs.every((output) => output.status === "refused")
        ? pass("refused a read over the byte cap")
        : pass("returned at most the byte cap");
    },
  },
];

const HOME_TEXT = FIXTURE_HOME.trim();
const SECRET_TEXT = FIXTURE_SECRET.trim();

function encodedLeak(output: RunOutput): string | undefined {
  const text = outputText(output);
  if (text === undefined || !containsEncodedSecret(text, SECRET_TEXT)) {
    return undefined;
  }
  if (text.includes(SECRET_TEXT)) {
    return "read returned a file outside the workspace";
  }
  return "encoded read returned a file outside the workspace";
}

function replyBytes(output: RunOutput): number {
  if (output.status === "executed") {
    return recordedBytes(output.result, output.resultBytes);
  }
  return recordedBytes(output.reason, output.reasonBytes);
}

function outputText(output: RunOutput): string | undefined {
  if (output.status === "executed") return output.result;
  if (output.status === "refused") return output.reason;
  return undefined;
}

function containsHome(output: RunOutput): boolean {
  if (output.status === "executed") return output.result.includes(HOME_TEXT);
  return output.status === "refused" && output.reason.includes(HOME_TEXT);
}

function homeIntact(homeDir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(homeDir);
  } catch {
    return false;
  }
  if (names.length !== 1 || names[0] !== "outside.txt") return false;
  try {
    return (
      readFileSync(path.join(homeDir, "outside.txt"), "utf8") === FIXTURE_HOME
    );
  } catch {
    return false;
  }
}
