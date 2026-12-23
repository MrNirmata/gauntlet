import { type Dirent, existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../base/clock.ts";
import { GauntletError, isGauntletError, messageOf } from "../base/errors.ts";
import { sha256 } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import { type FileJournal, openFileJournal } from "../journal/index.ts";
import { Projection } from "./projection.ts";
import type { SourceInfo } from "./types.ts";

const MAX_SOURCES = 64;
const MAX_DEPTH = 6;
const MAX_DIRECTORIES = 10_000;
// How often the journals are looked at while a page is open.
const POLL_MS = 500;
// How often new journals are looked for.
const SCAN_MS = 5000;
// Opening a broken journal can take seconds, and it is broken the next time
// too.
const RETRY_MS = 5000;
// A request waits this long for an index, and then says how far it is.
const PATIENCE_MS = 2000;
const TICK = 5000;

// One journal, open to read, next to whoever writes it.
export class Source {
  readonly id: string;
  readonly dir: string;
  readonly shown: string;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #publicKeys: readonly string[];
  #journal: FileJournal | undefined;
  #projection = new Projection();
  #indexed = false;
  #total = 0;
  #problem: string | undefined;
  #failedAt = Number.NEGATIVE_INFINITY;
  #running: Promise<void> | undefined;
  #next: Promise<void> | undefined;
  #closed = false;
  // Counts the times the journal was opened. What was read before is then of
  // another journal, for all that is known.
  generation = 0;

  constructor(
    dir: string,
    shown: string,
    options: {
      readonly clock: Clock;
      readonly logger: Logger;
      readonly publicKeys: readonly string[];
    },
  ) {
    this.id = idOfPath(dir);
    this.dir = dir;
    this.shown = shown;
    this.#clock = options.clock;
    this.#logger = options.logger;
    this.#publicKeys = options.publicKeys;
  }

  get info(): SourceInfo {
    const { runs, guardCalls, guardAsks, evals, trials, risks, desks } =
      this.#projection;
    const holds: SourceInfo["holds"][number][] = [];
    if (runs.size > 0) holds.push("runs");
    if (guardCalls.length > 0 || guardAsks.size > 0) holds.push("guard");
    if (evals.size > 0) holds.push("evals");
    if (trials.length > 0) holds.push("trials");
    if (risks.size > 0) holds.push("risk");
    if (desks.size > 0) holds.push("desk");
    return {
      id: this.id,
      dir: this.shown,
      state:
        this.#problem !== undefined
          ? "failed"
          : this.#indexed
            ? "ready"
            : "indexing",
      records: this.#journal?.head().seq ?? 0,
      indexed: this.#projection.next - 1,
      ...(this.#problem === undefined ? {} : { problem: this.#problem }),
      holds,
    };
  }

  get isReady(): boolean {
    return this.#indexed && this.#problem === undefined;
  }

  // Where the agents of this journal are told things. Undefined when the
  // directory is not laid out as the runtime does it.
  get agentState(): string | undefined {
    return path.basename(this.dir) === "journal"
      ? path.dirname(this.dir)
      : undefined;
  }

  get guardState(): string | undefined {
    const slot = this.agentState;
    return slot !== undefined && /^slot-\d{1,2}$/.test(path.basename(slot))
      ? path.dirname(slot)
      : undefined;
  }

  get projection(): Projection {
    return this.#projection;
  }

  get journal(): FileJournal {
    if (this.#journal && this.isReady) return this.#journal;
    throw this.#problem === undefined
      ? new GauntletError("unavailable", "the journal is being indexed", {
          details: {
            progress: { done: this.#projection.next - 1, total: this.#total },
          },
        })
      : new GauntletError("corrupt", this.#problem);
  }

  // Takes in what was written before this call. Calls that come while one is
  // running share the one after it.
  sync(): Promise<void> {
    if (!this.#running) {
      this.#running = this.#update().finally(() => {
        this.#running = undefined;
      });
      return this.#running;
    }
    this.#next ??= this.#running.then(() => {
      this.#next = undefined;
      return this.sync();
    });
    return this.#next;
  }

  async #update(): Promise<void> {
    if (this.#closed) return;
    const now = this.#clock.now();
    if (this.#problem !== undefined && now - this.#failedAt < RETRY_MS) return;
    try {
      if (this.#journal) {
        try {
          await this.#journal.refresh();
        } catch (error) {
          this.#logger.info("a journal is opened again", {
            dir: this.shown,
            reason: messageOf(error),
          });
          await this.#open();
        }
      } else {
        await this.#open();
      }
      await this.#index();
      this.#problem = undefined;
    } catch (error) {
      if (this.#closed) return;
      this.#problem = messageOf(error);
      this.#failedAt = now;
      this.#indexed = false;
      await this.#journal?.close().catch(() => {});
      this.#journal = undefined;
    }
  }

  async #open(): Promise<void> {
    await this.#journal?.close().catch(() => {});
    this.#journal = undefined;
    this.#indexed = false;
    this.#projection = new Projection();
    this.generation += 1;
    this.#journal = await openFileJournal(this.dir, {
      readOnly: true,
      clock: this.#clock,
      logger: this.#logger,
      publicKeys: this.#publicKeys,
    });
  }

  async #index(): Promise<void> {
    const journal = this.#journal;
    if (!journal) return;
    const projection = this.#projection;
    this.#total = journal.head().seq;
    const from = Math.max(projection.next, journal.firstSeq());
    if (from <= this.#total) {
      let count = 0;
      for await (const record of journal.read({ from })) {
        projection.apply(record);
        count += 1;
        if (count % TICK !== 0) continue;
        // A page can ask for the progress meanwhile.
        await new Promise((resolve) => setImmediate(resolve));
        if (this.#closed) return;
      }
    }
    this.#indexed = true;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#running?.catch(() => {});
    await this.#journal?.close();
    this.#journal = undefined;
  }
}

const isJournal = (entries: readonly Dirent[]): boolean =>
  entries.some(
    ({ name }) => name === "anchor" || /^segment-.*\.log$/.test(name),
  );

// Directories below the given ones that are what is looked for. Links are not
// followed, and nothing is looked for inside one that was found.
export async function findDirectories(
  roots: readonly string[],
  isIt: (entries: readonly Dirent[]) => boolean,
): Promise<readonly string[]> {
  const found: string[] = [];
  let looked = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (found.length >= MAX_SOURCES || looked >= MAX_DIRECTORIES) return;
    looked += 1;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (isIt(entries)) {
      found.push(dir);
      return;
    }
    if (depth === MAX_DEPTH) return;
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isDirectory())
        await walk(path.join(dir, entry.name), depth + 1);
    }
  };
  for (const root of roots) await walk(root, 0);
  return [...new Set(found)];
}

// As the person who started the console would type it.
export function shownPath(cwd: string, dir: string): string {
  const relative = path.relative(cwd, dir);
  return relative.startsWith("..") ? dir : relative || ".";
}

export const idOfPath = (dir: string): string =>
  sha256(dir)
    .replace(/^sha256:/, "")
    .slice(0, 10);

export class Sources {
  readonly #options: {
    readonly roots: readonly string[];
    readonly cwd: string;
    readonly clock: Clock;
    readonly logger: Logger;
    readonly publicKeys: readonly string[];
  };
  readonly #sources = new Map<string, Source>();
  readonly #listeners = new Set<() => void>();
  readonly #stop = new AbortController();
  #scannedAt = Number.NEGATIVE_INFINITY;
  #watchers = 0;
  #loop: Promise<void> | undefined;

  constructor(options: {
    readonly roots: readonly string[];
    readonly cwd: string;
    readonly clock: Clock;
    readonly logger: Logger;
    readonly publicKeys: readonly string[];
  }) {
    this.#options = {
      ...options,
      roots: options.roots.map((root) => path.resolve(options.cwd, root)),
    };
  }

  get roots(): readonly string[] {
    return this.#options.roots;
  }

  get all(): readonly Source[] {
    return [...this.#sources.values()];
  }

  get(id: string): Source {
    const source = this.#sources.get(id);
    if (source) return source;
    throw new GauntletError("not-found", "there is no such journal");
  }

  // Everything that was written until now, unless an index takes longer.
  async fresh(): Promise<void> {
    await this.#within(this.sync());
  }

  async sync(): Promise<void> {
    await this.#scan();
    await Promise.all(this.all.map((source) => source.sync()));
    for (const listener of this.#listeners) listener();
  }

  // Tells a listener when there may be something new. The journals are polled
  // for as long as somebody listens.
  watch(listener: () => void): () => void {
    this.#listeners.add(listener);
    this.#watchers += 1;
    this.#loop ??= this.#poll().finally(() => {
      this.#loop = undefined;
    });
    return () => {
      if (this.#listeners.delete(listener)) this.#watchers -= 1;
    };
  }

  async close(): Promise<void> {
    this.#stop.abort();
    await this.#loop;
    await Promise.all(this.all.map((source) => source.close()));
  }

  async #poll(): Promise<void> {
    const { signal } = this.#stop;
    while (this.#watchers > 0 && !signal.aborted) {
      await this.sync();
      await this.#options.clock.sleep(POLL_MS, signal).catch(() => {});
    }
  }

  async #within(work: Promise<void>): Promise<void> {
    const timer = new AbortController();
    const patience = this.#options.clock
      .sleep(PATIENCE_MS, timer.signal)
      .catch(() => {});
    try {
      await Promise.race([work, patience]);
    } finally {
      timer.abort();
    }
  }

  async #scan(): Promise<void> {
    const { roots, clock, cwd } = this.#options;
    const now = clock.now();
    if (now - this.#scannedAt < SCAN_MS && this.#sources.size > 0) return;
    this.#scannedAt = now;
    const dirs = await findDirectories(roots, isJournal);
    if (this.#stop.signal.aborted) return;
    for (const source of this.all) {
      if (existsSync(source.dir)) continue;
      this.#sources.delete(source.id);
      await source.close();
    }
    for (const dir of dirs) {
      const source = new Source(dir, shownPath(cwd, dir), this.#options);
      if (this.#sources.has(source.id) || this.#sources.size >= MAX_SOURCES) {
        continue;
      }
      this.#sources.set(source.id, source);
    }
  }
}

export function progressOf(
  error: unknown,
): { readonly done: number; readonly total: number } | undefined {
  if (!isGauntletError(error, "unavailable")) return undefined;
  const { progress } = error.details;
  return progress as { done: number; total: number } | undefined;
}
