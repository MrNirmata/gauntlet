import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  writeFileSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { decoders as d, tryDecode } from "../base/decode.ts";
import { GauntletError, messageOf } from "../base/errors.ts";
import { type JsonObject, parseJson, sha256 } from "../base/json.ts";

// What outlives a process and must not depend on how old it is or on which
// slot wrote it: the sessions that have read something untrusted, and the
// principals that are locked out. One small file for each, named by a digest,
// so that a gateway finds it without reading a journal, and sees at the next
// call what another gateway wrote. The journal has the same facts, and is read
// in full once when the directory is not there.

const DIRECTORY = "standing";
type Kind = "tainted" | "locked";
const KINDS: readonly Kind[] = ["tainted", "locked"];

export type Lockout = {
  readonly principal: string;
  readonly session: string;
  readonly at: number;
};

// What a journal from before this directory says.
export type Earlier = {
  readonly tainted: Iterable<string>;
  readonly locked: Iterable<Lockout>;
};

export class Standing {
  readonly #root: string;
  // Locked out here, and the disk did not take it yet.
  readonly #unwritten = new Map<string, Lockout>();

  constructor(stateDir: string) {
    this.#root = path.join(stateDir, DIRECTORY);
  }

  static async open(
    stateDir: string,
    earlier: () => Promise<Earlier>,
  ): Promise<Standing> {
    const standing = new Standing(stateDir);
    const root = standing.#root;
    const found = await readdir(root).catch((error: unknown) => {
      if (codeOf(error) === "ENOENT") return undefined;
      throw error;
    });
    if (!found) {
      const known = await earlier().catch((error: unknown) => {
        throw new GauntletError(
          "corrupt",
          `${root} is gone, and without it nobody knows who is locked out: ${messageOf(error)}. Put one of them back`,
          { cause: error },
        );
      });
      await build(stateDir, root, known);
      return standing;
    }
    if (KINDS.every((kind) => found.includes(kind))) return standing;
    throw new GauntletError(
      "corrupt",
      `${root} is not complete. Remove it, and the next start makes it again from the journal`,
    );
  }

  isTainted(session: string): boolean {
    return this.#has("tainted", session);
  }

  // Before the session gets to see the text.
  taint(session: string, at: number, sync: boolean): void {
    this.#write("tainted", session, { session, at }, sync);
  }

  isLocked(principal: string): boolean {
    const unwritten = this.#unwritten.get(principal);
    if (!unwritten) return this.#has("locked", principal);
    try {
      this.lock(unwritten);
    } catch {
      // The next call tries again.
    }
    return true;
  }

  // Holds in this process from now on, and throws when the disk does not take
  // it.
  lock(lockout: Lockout): void {
    const { principal } = lockout;
    this.#unwritten.set(principal, lockout);
    this.#write("locked", principal, { ...lockout }, true);
    this.#unwritten.delete(principal);
  }

  async lift(principal: string): Promise<void> {
    await unlink(this.#file("locked", principal));
    syncDirectory(path.join(this.#root, "locked"));
  }

  // Of everyone, or of one.
  async lockouts(principal?: string): Promise<readonly Lockout[]> {
    const directory = path.join(this.#root, "locked");
    const names = await readdir(directory).catch((error: unknown) => {
      if (codeOf(error) === "ENOENT") return [];
      throw error;
    });
    const found: Lockout[] = [];
    for (const name of names.sort()) {
      if (principal !== undefined && name !== sha256(principal)) continue;
      const text = await readFile(path.join(directory, name), "utf8");
      const lockout = readLockout(text, name);
      found.push(principal === undefined ? lockout : { ...lockout, principal });
    }
    return found;
  }

  // Yes when it cannot be told. That the file is not there says something
  // only while its directory is.
  #has(kind: Kind, id: string): boolean {
    const file = this.#file(kind, id);
    try {
      if (lstatSync(file, { throwIfNoEntry: false })) return true;
      return !lstatSync(path.dirname(file)).isDirectory();
    } catch {
      return true;
    }
  }

  #file(kind: Kind, id: string): string {
    return path.join(this.#root, kind, sha256(id));
  }

  #write(kind: Kind, id: string, content: JsonObject, sync: boolean): void {
    const file = this.#file(kind, id);
    try {
      writeMarker(file, content, sync);
    } catch (error) {
      if (codeOf(error) === "EEXIST") return;
      throw new GauntletError(
        "unavailable",
        `cannot write to ${this.#root}: ${codeOf(error) ?? messageOf(error)}`,
        { cause: error },
      );
    }
  }
}

// Complete or not there. Of two gateways that start at once, the first one's
// stays, and it had the same journal to read.
async function build(
  stateDir: string,
  root: string,
  earlier: Earlier,
): Promise<void> {
  const temp = await mkdtemp(path.join(stateDir, `.${DIRECTORY}-`));
  try {
    for (const kind of KINDS)
      await mkdir(path.join(temp, kind), { mode: 0o700 });
    // Not synced one by one, since there can be many. That the file is there
    // is all it says, and the directory is synced below.
    for (const session of earlier.tainted) {
      writeMarker(
        path.join(temp, "tainted", sha256(session)),
        { session },
        false,
      );
    }
    for (const lockout of earlier.locked) {
      const file = path.join(temp, "locked", sha256(lockout.principal));
      writeMarker(file, { ...lockout }, true);
    }
    for (const kind of KINDS) syncDirectory(path.join(temp, kind));
    await rename(temp, root).catch((error: unknown) => {
      if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(codeOf(error) ?? "")) {
        throw error;
      }
      // Windows says EPERM for a name that is taken, and for other things.
      if (!lstatSync(root, { throwIfNoEntry: false })) throw error;
    });
    syncDirectory(stateDir);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function writeMarker(file: string, content: JsonObject, sync: boolean): void {
  const { O_CREAT, O_EXCL, O_WRONLY } = constants;
  const handle = openSync(file, O_CREAT | O_EXCL | O_WRONLY, 0o600);
  try {
    writeFileSync(handle, `${JSON.stringify(content)}\n`);
    if (sync) fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  if (sync) syncDirectory(path.dirname(file));
}

function syncDirectory(directory: string): void {
  // Windows cannot open a directory, and has no such step.
  if (process.platform === "win32") return;
  const handle = openSync(directory, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

const lockout = d.object({
  principal: d.string(),
  session: d.string(),
  at: d.number(),
});

// A file that a crash cut short locks out all the same.
function readLockout(text: string, name: string): Lockout {
  try {
    const result = tryDecode(lockout, parseJson(text));
    if (result.ok) return result.value;
  } catch {}
  return { principal: `unreadable: ${name}`, session: "", at: 0 };
}

function codeOf(error: unknown): string | undefined {
  const code = error instanceof Error ? Reflect.get(error, "code") : undefined;
  return typeof code === "string" ? code : undefined;
}
