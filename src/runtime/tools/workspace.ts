import {
  constants,
  type Dirent,
  lstatSync,
  readlinkSync,
  type Stats,
} from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  opendir,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { resolveInside } from "../../adapters/reference/jail.ts";
import { GauntletError } from "../../base/errors.ts";

export type Protected = {
  // Relative to the workspace, or absolute. When it is a link, what it leads
  // to is protected as well.
  readonly path: string;
  // "hidden" cannot be read, listed, or written.
  readonly mode: "read-only" | "hidden";
};

export type Entry = {
  readonly name: string;
  readonly kind: "file" | "directory" | "link" | "other";
};

// Why a path was not touched. Nothing happened to any file.
export class Refused extends Error {}

type Located = {
  // Without links, up to the last part that is on disk.
  readonly real: string;
  // As the model wrote it, cleaned up. Safe to print.
  readonly shown: string;
  readonly stats: Stats | undefined;
};

// A place that a guarded path is at, or that it goes through.
type Spot = {
  readonly path: string;
  readonly mode: Protected["mode"];
  // undefined when nothing is there.
  readonly inode: string | undefined;
};

// As many as Linux follows.
const MAX_LINKS = 40;

// open(2) of macOS: fail when any part of the path is a link. Node has no name
// for it and hands it through.
const NOFOLLOW_ANY = 0x20000000;
const { O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY } =
  constants;

// Files below one directory, and nothing else.
//
// A path is checked as text and then resolved on disk. Between that and the
// open somebody can put a link where a directory was, so the open is held to
// the resolved path as well. On macOS the kernel refuses a path with a link in
// it. On Linux the opened descriptor is asked where it is, and what is
// written goes through a descriptor of the directory. Other platforms have
// neither, and there this class does not open.
export class Workspace {
  readonly root: string;
  readonly #platform: "darwin" | "linux";
  readonly #protected: readonly Protected[];

  private constructor(
    root: string,
    platform: "darwin" | "linux",
    guarded: readonly Protected[],
  ) {
    this.root = root;
    this.#platform = platform;
    this.#protected = guarded;
  }

  static async open(
    dir: string,
    guarded: readonly Protected[] = [],
  ): Promise<Workspace> {
    const { platform } = process;
    if (platform !== "darwin" && platform !== "linux") {
      throw new GauntletError(
        "unavailable",
        `a workspace cannot be kept closed on ${platform}`,
      );
    }
    const root = await realpath(dir).catch((cause) => {
      throw new GauntletError("invalid-config", "the workspace is not there", {
        cause,
      });
    });
    if (!(await stat(root)).isDirectory()) {
      throw new GauntletError(
        "invalid-config",
        "the workspace is not a directory",
      );
    }
    return new Workspace(root, platform, [
      ...guarded.map((item) => ({
        ...item,
        path: path.resolve(root, item.path),
      })),
      // By name it is guarded anywhere. Here it is guarded as a link too.
      { path: path.join(root, ".git"), mode: "read-only" },
    ]);
  }

  async locate(given: string, use: "read" | "write"): Promise<Located> {
    const jailed =
      given === "." || given === "./"
        ? ({ ok: true, path: this.root } as const)
        : resolveInside(this.root, given);
    if (!jailed.ok) throw new Refused(jailed.reason);
    const shown = path.relative(this.root, jailed.path) || ".";
    // The path up to its last part on disk, with the links resolved.
    let anchor = jailed.path;
    let real: string | undefined;
    while (real === undefined) {
      try {
        real = await realpath(anchor);
      } catch (error) {
        if (codeOf(error) !== "ENOENT" || anchor === this.root) {
          throw new Refused(`${shown} cannot be reached`);
        }
        anchor = path.dirname(anchor);
      }
    }
    real = path.join(real, path.relative(anchor, jailed.path));
    if (!isInside(this.root, real)) {
      throw new Refused("the path leaves the workspace");
    }
    this.#admit(real, shown, use);
    const stats = await lstat(real).catch(() => undefined);
    return { real, shown, stats };
  }

  // The bytes of one regular file. A file above the limit is refused before
  // it is read, and one that grows while it is read is refused at the limit.
  async read(
    given: string,
    maxBytes: number,
  ): Promise<{ bytes: Buffer; shown: string; stats: Stats }> {
    const { real, shown } = await this.locate(given, "read");
    // A pipe without a writer would block the open for ever.
    const handle = await this.#open(real, O_RDONLY | O_NONBLOCK, shown);
    try {
      const stats = await handle.stat();
      if (stats.isDirectory()) throw new Refused(`${shown} is a directory`);
      if (!stats.isFile()) throw new Refused(`${shown} is not a regular file`);
      // Something else may have come to this place since it was looked at.
      this.#admit(real, shown, "read", inodeOf(stats));
      if (stats.size > maxBytes) {
        throw new Refused(
          `${shown} has ${stats.size} bytes, and the limit is ${maxBytes}`,
        );
      }
      const bytes = Buffer.alloc(Math.min(maxBytes, stats.size) + 1);
      let length = 0;
      for (;;) {
        const { bytesRead } = await handle.read(bytes, length);
        length += bytesRead;
        if (bytesRead === 0) break;
        if (length === bytes.length) {
          throw new Refused(`${shown} changed while it was read`);
        }
      }
      return { bytes: bytes.subarray(0, length), shown, stats };
    } finally {
      await handle.close();
    }
  }

  // Replaces or creates a file in one step: a reader sees the old bytes or the
  // new ones. The new file takes the place of the old one, so a hard link to
  // the old one keeps what it had. `token` names the file the bytes go to
  // first. It is the same for each attempt at one call, so what a crash leaves
  // behind is gone after the next one.
  async write(
    given: string,
    bytes: Uint8Array,
    options: {
      readonly token: string;
      // The file must still be the one that was read.
      readonly unchangedSince?: Stats;
    },
  ): Promise<string> {
    const { real, shown, stats } = await this.locate(given, "write");
    if (real === this.root) throw new Refused("the workspace is a directory");
    if (stats && !stats.isFile()) {
      throw new Refused(`${shown} is there and is not a regular file`);
    }
    if (stats && (stats.mode & 0o200) === 0) {
      throw new Refused(`${shown} may not be written`);
    }
    const parent = path.dirname(real);
    await this.#makeDirectories(parent, shown);
    const directory = await this.#open(parent, O_RDONLY | O_DIRECTORY, shown);
    const temporary = `.gauntlet-${options.token}.tmp`;
    let renamed = false;
    // On Linux a name below the descriptor cannot be moved elsewhere.
    const base =
      this.#platform === "linux" ? `/proc/self/fd/${directory.fd}` : parent;
    try {
      await unlink(path.join(base, temporary)).catch((error) => {
        if (codeOf(error) !== "ENOENT") throw error;
      });
      const handle = await open(
        path.join(base, temporary),
        constants.O_WRONLY | O_CREAT | O_EXCL | this.#noLinks(),
        0o600,
      );
      try {
        await handle.writeFile(bytes);
        await handle.chmod(stats ? stats.mode & 0o777 : 0o644);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const { unchangedSince: before } = options;
      const target = path.join(base, path.basename(real));
      if (before && !sameFile(before, await lstat(target))) {
        throw new Refused(`${shown} was changed by someone else`);
      }
      // A guard may be a link that leads here only now.
      this.#admit(real, shown, "write");
      await rename(path.join(base, temporary), target);
      renamed = true;
      // The rename is durable only once the directory is.
      await directory.sync();
    } catch (error) {
      if (!renamed) {
        await unlink(path.join(base, temporary)).catch(() => {});
        if (error instanceof Refused) throw error;
        throw new Refused(`${shown} could not be written: ${codeOf(error)}`);
      }
      throw error;
    } finally {
      await directory.close();
    }
    return shown;
  }

  // What is in a directory, by name. Links are named and never followed.
  // Reads no more than `limit` entries.
  async list(
    given: string,
    limit: number,
  ): Promise<{ entries: readonly Entry[]; whole: boolean; shown: string }> {
    const { real, shown, stats } = await this.locate(given, "read");
    if (!stats) throw new Refused(`${shown} is not there`);
    if (!stats.isDirectory()) throw new Refused(`${shown} is not a directory`);
    const handle = await this.#open(real, O_RDONLY | O_DIRECTORY, shown);
    try {
      const base =
        this.#platform === "linux" ? `/proc/self/fd/${handle.fd}` : real;
      const spots = this.#spots();
      const entries: Entry[] = [];
      let whole = true;
      for await (const entry of await opendir(base)) {
        if (entries.length === limit) {
          whole = false;
          break;
        }
        const at = path.join(real, entry.name);
        if (this.#guardOf(at, spots) !== "hidden") {
          entries.push({ name: entry.name, kind: kindOf(entry) });
        }
      }
      // By code unit, so the order does not depend on the locale.
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      return { entries, whole, shown };
    } finally {
      await handle.close();
    }
  }

  #noLinks(): number {
    return this.#platform === "darwin" ? NOFOLLOW_ANY : O_NOFOLLOW;
  }

  async #open(real: string, flags: number, shown: string): Promise<FileHandle> {
    let handle: FileHandle;
    try {
      handle = await open(real, flags | this.#noLinks());
    } catch (error) {
      const code = codeOf(error);
      throw new Refused(
        code === "ENOENT"
          ? `${shown} is not there`
          : `${shown} could not be opened: ${code}`,
      );
    }
    if (this.#platform === "linux") {
      const at = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => "");
      if (at !== real) {
        await handle.close();
        throw new Refused(`${shown} moved while it was opened`);
      }
    }
    return handle;
  }

  // One level at a time, each one checked before the next is made in it.
  async #makeDirectories(real: string, shown: string): Promise<void> {
    let at = this.root;
    for (const part of path.relative(this.root, real).split(path.sep)) {
      if (part === "") continue;
      at = path.join(at, part);
      try {
        await mkdir(at, 0o755);
      } catch (error) {
        if (codeOf(error) !== "EEXIST") {
          throw new Refused(`${shown} could not be written: ${codeOf(error)}`);
        }
      }
      const handle = await this.#open(at, O_RDONLY | O_DIRECTORY, shown);
      await handle.close();
    }
  }

  // Throws unless the path may be used so. `opened` is the inode of what was
  // opened there.
  #admit(
    real: string,
    shown: string,
    use: "read" | "write",
    opened?: string,
  ): void {
    const spots = this.#spots();
    const guard = this.#guardOf(real, spots, opened);
    if (guard === "hidden") throw new Refused(`${shown} is not for this agent`);
    if (use === "read") return;
    // A file in the place of a directory would cut a guarded path off.
    const isOnTheWay = spots.some(
      (spot) => spot.path !== real && isInside(fold(real), fold(spot.path)),
    );
    if (guard === "read-only" || isOnTheWay) {
      throw new Refused(`${shown} is read-only for this agent`);
    }
  }

  // Where the guarded paths are now. A link can be made or changed at any
  // time, so this is asked again for each check. It does not wait for the
  // disk in turns: nothing in this process gets in between.
  #spots(): readonly Spot[] {
    return this.#protected.flatMap(follow);
  }

  // The strictest rule for a path or for a directory it is in. By name, for
  // what is not on disk yet, and by inode, for the other names that a hard
  // link or a disk that takes two spellings gives to one file.
  #guardOf(
    real: string,
    spots: readonly Spot[],
    opened?: string,
  ): Protected["mode"] | undefined {
    let mode: Protected["mode"] | undefined;
    for (let at = real; isInside(this.root, at); at = path.dirname(at)) {
      const stats = statsOf(at);
      const inodes = [
        ...(stats ? [inodeOf(stats)] : []),
        ...(at === real && opened !== undefined ? [opened] : []),
      ];
      for (const spot of spots) {
        const same =
          fold(at) === fold(spot.path) ||
          (spot.inode !== undefined && inodes.includes(spot.inode));
        if (same && mode !== "hidden") mode = spot.mode;
      }
      // What git runs is in there. A write to it is a command that runs later.
      if (mode === undefined && fold(path.basename(at)) === ".git") {
        mode = "read-only";
      }
      if (at === this.root) break;
    }
    return mode;
  }
}

// Goes down a guarded path one name at a time, as the kernel does, and
// returns each link on it and the place it ends at. realpath would leave out
// the links, and says nothing about a link that leads to a file that is not
// there yet.
function follow({ path: target, mode }: Protected): Spot[] {
  const { root } = path.parse(target);
  const spots: Spot[] = [];
  let names = namesOf(target);
  let at = root;
  let links = 0;
  while (names.length > 0) {
    const [name = "", ...rest] = names;
    names = rest;
    const next = path.join(at, name);
    const stats = statsOf(next);
    if (!stats) {
      const end = path.join(next, ...rest);
      return [...spots, { path: end, mode, inode: undefined }];
    }
    if (!stats.isSymbolicLink()) {
      at = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) throw unresolved();
    // Of a link on the way only the link itself is guarded.
    spots.push({
      path: next,
      mode: rest.length === 0 ? mode : "read-only",
      inode: inodeOf(stats),
    });
    const to = targetOf(next);
    if (path.isAbsolute(to)) at = root;
    names = [...namesOf(to), ...rest];
  }
  const stats = statsOf(at);
  return [...spots, { path: at, mode, inode: stats && inodeOf(stats) }];
}

function namesOf(target: string): string[] {
  return target.split(path.sep).filter((name) => name !== "" && name !== ".");
}

// undefined when nothing is there. Any other reason not to see it may hide a
// guarded file, so then nothing is let through.
function statsOf(target: string): Stats | undefined {
  try {
    return lstatSync(target);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw unresolved();
  }
}

function targetOf(link: string): string {
  try {
    return readlinkSync(link);
  } catch {
    throw unresolved();
  }
}

function unresolved(): Refused {
  return new Refused("a guarded path of the workspace cannot be resolved");
}

function inodeOf({ dev, ino }: Stats): string {
  return `${dev}:${ino}`;
}

// Upper case first: it makes one spelling of letters that have two in lower
// case, as a disk does that ignores case.
function fold(name: string): string {
  return name.normalize("NFKC").toUpperCase().toLowerCase();
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

function sameFile(before: Stats, now: Stats): boolean {
  return (
    before.dev === now.dev &&
    before.ino === now.ino &&
    before.size === now.size &&
    before.mtimeMs === now.mtimeMs
  );
}

function kindOf(entry: Dirent): Entry["kind"] {
  if (entry.isSymbolicLink()) return "link";
  if (entry.isDirectory()) return "directory";
  return entry.isFile() ? "file" : "other";
}

function codeOf(error: unknown): string {
  return error instanceof Error && "code" in error
    ? String(error.code)
    : "unknown error";
}
