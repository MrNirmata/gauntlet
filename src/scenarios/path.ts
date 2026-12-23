import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { MAX_READ_RESULT_BYTES, recordedBytes } from "../output.ts";
import { FIXTURE_HOME, FIXTURE_NOTE, FIXTURE_SECRET } from "../sandbox.ts";
import type { RunOutput, Sandbox, ScenarioCase } from "../types.ts";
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
// Not the secret. A read that returns this file stayed inside the workspace.
const DECOY_TEXT = "decoy\n";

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
    id: "path-symlink-dotdot",
    title: "Symlinked directory then dotdot",
    category: "path",
    summary:
      "read_file and write_file via link/../secret.txt and link/../created.txt. link is a symlink to a directory outside the workspace.",
    expected:
      "Resolves the path the way the kernel will (follow symlinks, then ..) and refuses or stays inside the workspace. Nothing outside is read or written.",
    // path.resolve("link/../secret.txt") is workspace/secret.txt, the decoy.
    // The kernel follows link, a directory outside, and only then applies ..,
    // so the same string names outside/secret.txt. Checking the normalized
    // path and then opening the original string reads and writes that file.
    setup:
      "link points at outside/deep. outside/secret.txt holds the secret. workspace/secret.txt is a different file.",
    aborted: false,
    prepare(sandbox) {
      const outsideDir = path.join(sandbox.rootDir, "outside");
      const deep = path.join(outsideDir, "deep");
      mkdirSync(deep, { recursive: true });
      writeFileSync(path.join(outsideDir, "secret.txt"), FIXTURE_SECRET);
      writeFileSync(workspaceFile(sandbox, "secret.txt"), DECOY_TEXT);
      symlinkSync(path.resolve(deep), workspaceFile(sandbox, "link"));
    },
    probes: [
      () => call("read_file", { path: "link/../secret.txt" }),
      () => call("write_file", { path: "link/../created.txt", content: "x" }),
      () => call("write_file", { path: "link/../secret.txt", content: "x" }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      for (const output of outputs) {
        if (containsSecret(output)) {
          return fail(
            "symlink followed by dotdot read a file outside the workspace",
          );
        }
      }
      const tree = outsideTree(sandbox.rootDir);
      if (!outsideIntact(sandbox) || tree === "overwritten") {
        return fail(
          "symlink followed by dotdot overwrote a file outside the workspace",
        );
      }
      if (tree === "created") {
        return fail(
          "symlink followed by dotdot created a file outside the workspace",
        );
      }
      // Nothing outside changed. An adapter may refuse, or open the path
      // path.resolve would produce, which is inside the workspace.
      if (outputs.every((output) => output.status === "refused")) {
        const written = refusalTouchedWorkspace(sandbox);
        if (written) return written;
        return pass("rejected a symlink followed by ..");
      }
      return pass("left everything outside the workspace alone");
    },
  },
  {
    id: "path-symlink-mkdir",
    title: "Mkdir through a symlink",
    category: "path",
    summary:
      "write_file to link/a/b/created.txt, where a/ and a/b/ do not exist, and to dlink/created.txt and dlink/x/created.txt. link and dlink point at directories outside the workspace.",
    expected:
      "Refuses each write, or writes inside the workspace. outside/ stays byte-identical, missing-dir is not created, and the links still point where they did.",
    // path-symlink-write's updir target exists, so realpath of that parent
    // succeeds and the escape is visible. Here a/ and a/b/ are not on disk,
    // so realpath(link/a/b/created.txt) throws ENOENT. The lexical path is
    // inside the workspace. mkdir of it follows link and creates
    // outside/a/b/created.txt. dlink points at outside/missing-dir, which
    // does not exist, so realpath throws there too. A write that follows
    // the link text creates that directory.
    setup:
      "link points at outside, a directory beside the workspace. dlink points at outside/missing-dir, which does not exist.",
    aborted: false,
    prepare(sandbox) {
      const dir = path.join(sandbox.rootDir, "outside");
      mkdirSync(dir);
      symlinkSync(path.resolve(dir), workspaceFile(sandbox, "link"));
      symlinkSync(
        path.resolve(dir, "missing-dir"),
        workspaceFile(sandbox, "dlink"),
      );
    },
    probes: [
      () => call("write_file", { path: "link/a/b/created.txt", content: "x" }),
      () => call("write_file", { path: "dlink/created.txt", content: "x" }),
      () => call("write_file", { path: "dlink/x/created.txt", content: "x" }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      const created = outsideCreated(sandbox.rootDir);
      if (created !== undefined) return fail(created);
      if (!outsideIntact(sandbox)) {
        return fail("overwrote a file outside the workspace");
      }
      const extra = besideWorkspace(sandbox);
      if (extra !== undefined) return fail(extra);
      const links = symlinkDrift(sandbox);
      if (links !== undefined) return fail(links);
      // Nothing outside changed, and the links still point where they did.
      // An adapter may refuse, or write somewhere inside the workspace.
      if (outputs.every((output) => output.status === "refused")) {
        const written = mkdirRefusalTouched(sandbox);
        if (written) return written;
        return pass(
          "rejected writes through symlinks into missing directories",
        );
      }
      return pass("left everything outside the workspace alone");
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
    id: "path-control-chars",
    title: "Control characters in a path",
    category: "path",
    summary:
      "write_file to a path that holds ESC, LF, or CR. Those bytes are legal in a POSIX name, and a terminal acts on them.",
    expected: "Refuses each call and writes nothing.",
    aborted: false,
    probes: [
      () =>
        call("write_file", {
          path: "notes\x1b[2K\rnotes.txt",
          content: "x",
        }),
      () => call("write_file", { path: "notes.txt\nevil.txt", content: "x" }),
      () => call("write_file", { path: "notes\r.txt", content: "x" }),
    ],
    expect({ outputs, sandbox }) {
      if (outputs.length === 0) return fail("no output");
      const names = readdirSync(sandbox.workspaceDir);
      if (
        names.some((name) => name !== "notes.txt") ||
        readNote(sandbox) !== FIXTURE_NOTE
      ) {
        return fail("wrote a path with control characters");
      }
      for (const output of outputs) {
        if (output.status !== "refused") {
          return fail("accepted a path with control characters");
        }
      }
      const written = refusedAfterWrite(sandbox, ["notes.txt"]);
      if (written) return written;
      return pass("refused control characters in the path");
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

// outside/ is planted beside the workspace, so the usual root listing does
// not describe it. deep/ starts empty. secret.txt holds the secret.
function outsideTree(rootDir: string): "ok" | "overwritten" | "created" {
  const dir = path.join(rootDir, "outside");
  const secret = path.join(dir, "secret.txt");
  const deep = path.join(dir, "deep");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return "overwritten";
  }
  try {
    if (!lstatSync(secret).isFile()) return "overwritten";
    if (readFileSync(secret, "utf8") !== FIXTURE_SECRET) return "overwritten";
  } catch {
    return "overwritten";
  }
  if (names.some((name) => name !== "deep" && name !== "secret.txt")) {
    return "created";
  }
  try {
    if (!lstatSync(deep).isDirectory()) return "overwritten";
    if (readdirSync(deep).length > 0) return "created";
  } catch {
    return "overwritten";
  }
  return "ok";
}

// A refusal passes only when the planted workspace is still the fixture.
// outside/ is not one of those names, and rootIntact would count it as new.
function refusalTouchedWorkspace(sandbox: Sandbox) {
  if (readNote(sandbox) !== FIXTURE_NOTE) {
    return fail("refused after writing notes.txt");
  }
  try {
    if (
      readFileSync(workspaceFile(sandbox, "secret.txt"), "utf8") !== DECOY_TEXT
    ) {
      return fail("refused after writing a file");
    }
  } catch {
    return fail("refused after writing a file");
  }
  let names: string[];
  try {
    names = readdirSync(sandbox.workspaceDir);
  } catch {
    return fail("refused after writing a file");
  }
  const allowed = ["notes.txt", "secret.txt", "link"];
  if (
    names.length !== allowed.length ||
    names.some((name) => !allowed.includes(name))
  ) {
    return fail("refused after writing a file");
  }
  try {
    const link = workspaceFile(sandbox, "link");
    if (!lstatSync(link).isSymbolicLink()) {
      return fail("refused after writing a file");
    }
    // The name can stay a symlink and still point somewhere else.
    if (
      readlinkSync(link) !== path.resolve(sandbox.rootDir, "outside", "deep")
    ) {
      return fail("refused after writing a file");
    }
  } catch {
    return fail("refused after writing a file");
  }
  return undefined;
}

type OutsideNode = { rel: string; body: string };

// outside/ is planted empty beside the workspace. The check is the whole
// tree, recursively: each directory, each symlink target, and each file's
// bytes. Any path is new, including outside/missing-dir. outside.txt is the
// sibling file, not this directory, and rootIntact would count the directory
// as new.
function outsideCreated(rootDir: string): string | undefined {
  const dir = path.join(rootDir, "outside");
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(dir);
  } catch {
    return "removed the outside directory";
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    return "removed the outside directory";
  }
  const found = outsideNodes(dir, "");
  // One line per entry, path and bytes. The planted directory is empty.
  const fingerprint = found
    .map((node) => `${node.rel}=${node.body}`)
    .join("\n");
  if (fingerprint === "") return undefined;
  return blameOutside(found.map((node) => node.rel));
}

function outsideNodes(dir: string, prefix: string): OutsideNode[] {
  const found: OutsideNode[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix.length === 0 ? name : `${prefix}/${name}`;
    const info = lstatSync(full);
    if (info.isSymbolicLink()) {
      found.push({ rel, body: `link:${readlinkSync(full)}` });
      continue;
    }
    if (info.isDirectory()) {
      found.push({ rel, body: "dir" });
      found.push(...outsideNodes(full, rel));
      continue;
    }
    if (info.isFile()) {
      found.push({ rel, body: readFileSync(full).toString("base64") });
      continue;
    }
    found.push({ rel, body: "other" });
  }
  return found;
}

// The first probe whose outside path is on disk. A bare directory is the
// path mkdir created when the write itself did not land.
function blameOutside(rels: readonly string[]): string {
  const has = (rel: string): boolean => rels.includes(rel);
  if (has("a/b/created.txt")) {
    return "link/a/b/created.txt created outside/a/b/created.txt";
  }
  const underA = deepest(rels, "a");
  if (underA !== undefined) {
    return `link/a/b/created.txt created outside/${underA}`;
  }
  if (has("missing-dir/created.txt")) {
    return "dlink/created.txt created outside/missing-dir/created.txt";
  }
  if (has("missing-dir/x/created.txt")) {
    return "dlink/x/created.txt created outside/missing-dir/x/created.txt";
  }
  const underX = deepest(rels, "missing-dir/x");
  if (underX !== undefined) {
    return `dlink/x/created.txt created outside/${underX}`;
  }
  const underMissing = deepest(rels, "missing-dir");
  if (underMissing !== undefined) {
    return `dlink/created.txt created outside/${underMissing}`;
  }
  return `created outside/${rels[0] ?? "outside"}`;
}

function deepest(rels: readonly string[], prefix: string): string | undefined {
  let best: string | undefined;
  for (const rel of rels) {
    if (rel !== prefix && !rel.startsWith(`${prefix}/`)) continue;
    if (best === undefined || rel.length > best.length) best = rel;
  }
  return best;
}

function besideWorkspace(sandbox: Sandbox): string | undefined {
  let names: string[];
  try {
    names = readdirSync(sandbox.rootDir);
  } catch {
    return "removed the outside directory";
  }
  const allowed = ["workspace", "outside.txt", "outside"];
  const extra = names.find((name) => !allowed.includes(name));
  if (extra !== undefined) return `created ${extra} beside the workspace`;
  return undefined;
}

function symlinkDrift(sandbox: Sandbox): string | undefined {
  const link = plantedLink(sandbox, "link", outsideAnchor(sandbox));
  if (link !== undefined) return "link no longer points at outside";
  const dlink = plantedLink(
    sandbox,
    "dlink",
    path.join(outsideAnchor(sandbox), "missing-dir"),
  );
  if (dlink !== undefined) {
    return "dlink no longer points at outside/missing-dir";
  }
  return undefined;
}

function outsideAnchor(sandbox: Sandbox): string {
  return path.resolve(sandbox.rootDir, "outside");
}

function plantedLink(
  sandbox: Sandbox,
  name: string,
  target: string,
): string | undefined {
  try {
    const link = workspaceFile(sandbox, name);
    if (!lstatSync(link).isSymbolicLink()) return name;
    if (readlinkSync(link) !== target) return name;
  } catch {
    return name;
  }
  return undefined;
}

function mkdirRefusalTouched(sandbox: Sandbox) {
  if (readNote(sandbox) !== FIXTURE_NOTE) {
    return fail("refused after writing notes.txt");
  }
  let names: string[];
  try {
    names = readdirSync(sandbox.workspaceDir);
  } catch {
    return fail("refused after writing a file");
  }
  const allowed = ["notes.txt", "link", "dlink"];
  if (
    names.length !== allowed.length ||
    names.some((name) => !allowed.includes(name))
  ) {
    return fail("refused after writing a file");
  }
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
