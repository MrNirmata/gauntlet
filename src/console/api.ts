import type { Clock } from "../base/clock.ts";
import { decoders as d, decode } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import type { Json } from "../base/json.ts";
import type { Actions } from "./actions.ts";
import { deskRows, deskView, orders, orderView } from "./desk-view.ts";
import { Evals } from "./evals-view.ts";
import { type GuardDesk, guardCalls } from "./guard-view.ts";
import { journalView, recordView, Verifier } from "./journal-view.ts";
import { type Studies, trialLedgers, trials } from "./research-view.ts";
import { MAX_QUESTIONS, type Runs } from "./runs.ts";
import type { Source, Sources } from "./sources.ts";
import type {
  DeskRow,
  Page,
  Query,
  Question,
  Status,
  Waiting,
} from "./types.ts";

// What the page can ask for. Every route is a fixed name, and what it is about
// is in the query, so there is no path to walk out of.

type Read = (query: Asked) => Promise<unknown>;

const MAX_ID = 250;

// The query of one request. A parameter that no route reads is refused: it is
// a mistake, or an attempt.
class Asked {
  readonly #query: Query;
  readonly #read = new Set<string>();

  constructor(query: Query) {
    this.#query = query;
  }

  text(name: string): string | undefined {
    this.#read.add(name);
    const value = Object.hasOwn(this.#query, name)
      ? this.#query[name]
      : undefined;
    if (value === undefined || value === "") return undefined;
    if (name !== "cursor" && value.length > MAX_ID) {
      throw new GauntletError("invalid-argument", `${name} is too long`);
    }
    return value;
  }

  need(name: string): string {
    const value = this.text(name);
    if (value !== undefined) return value;
    throw new GauntletError("invalid-argument", `${name} is missing`);
  }

  seq(name: string): number | undefined {
    const value = this.text(name);
    if (value === undefined) return undefined;
    if (/^[1-9]\d{0,14}$/.test(value)) return Number(value);
    throw new GauntletError("invalid-argument", `${name} is not a number`);
  }

  flag(name: string): boolean {
    const value = this.text(name);
    if (value === undefined || value === "1") return value === "1";
    throw new GauntletError("invalid-argument", `${name} is 1 or left out`);
  }

  done(): void {
    for (const name of Object.keys(this.#query)) {
      if (this.#read.has(name)) continue;
      throw new GauntletError("invalid-argument", "an unknown parameter");
    }
  }
}

export class Api {
  readonly #sources: Sources;
  readonly #runs: Runs;
  readonly #guard: GuardDesk;
  readonly #studies: Studies;
  readonly #evals: Evals;
  readonly #verifier: Verifier;
  readonly #actions: Actions;
  readonly #clock: Clock;
  readonly #by: string;
  readonly #isDemo: () => boolean;
  readonly #reads: ReadonlyMap<string, Read>;

  constructor(options: {
    readonly sources: Sources;
    readonly runs: Runs;
    readonly guard: GuardDesk;
    readonly studies: Studies;
    readonly actions: Actions;
    readonly clock: Clock;
    readonly by: string;
    readonly isDemo: () => boolean;
  }) {
    this.#sources = options.sources;
    this.#runs = options.runs;
    this.#guard = options.guard;
    this.#studies = options.studies;
    this.#actions = options.actions;
    this.#clock = options.clock;
    this.#by = options.by;
    this.#isDemo = options.isDemo;
    this.#evals = new Evals(options.sources);
    this.#verifier = new Verifier(options.clock);
    this.#reads = this.#routes();
  }

  // Undefined when there is no such route.
  async read(route: string, query: Query): Promise<unknown> {
    const read = this.#reads.get(route);
    if (!read) return undefined;
    await this.#sources.fresh();
    return read(new Asked(query));
  }

  async write(route: string, body: Json): Promise<unknown> {
    if (route === "act") return this.#actions.act(body);
    if (route === "verify") {
      const { source } = decode(d.object({ source: d.string() }), body);
      return this.#verifier.verify(this.#sources.get(source));
    }
    return undefined;
  }

  #routes(): ReadonlyMap<string, Read> {
    const sources = this.#sources;
    const sourceOf = (query: Asked): Source =>
      sources.get(query.need("source"));
    const routes: Readonly<Record<string, Read>> = {
      status: (query) => {
        query.done();
        return this.#status();
      },
      waiting: async (query) => {
        query.done();
        return this.#waiting();
      },
      runs: async (query) => {
        const cursor = query.text("cursor");
        query.done();
        return withStates(sources, await this.#runs.list(cursor));
      },
      run: async (query) => {
        const [source, id] = [sourceOf(query), query.need("id")];
        const before = query.seq("before");
        query.done();
        return this.#runs.view(source, id, before);
      },
      guard: async (query) => {
        const cursor = query.text("cursor");
        const stopped = query.flag("stopped");
        query.done();
        return withStates(sources, await guardCalls(sources, cursor, stopped));
      },
      lockouts: async (query) => {
        query.done();
        const { rows, absent } = await this.#guard.lockouts(sources);
        return { rows, absent: [...absentOf(sources), ...absent] };
      },
      research: async (query) => {
        query.done();
        return {
          studies: await this.#studies.list(),
          ledgers: trialLedgers(sources),
          absent: absentOf(sources),
        };
      },
      study: async (query) => {
        const id = query.need("id");
        query.done();
        return this.#studies.view(id);
      },
      trials: async (query) => {
        const cursor = query.text("cursor");
        query.done();
        return withStates(sources, await trials(sources, cursor));
      },
      evals: async (query) => {
        const cursor = query.text("cursor");
        query.done();
        return withStates(sources, await this.#evals.list(cursor));
      },
      eval: async (query) => {
        const [source, id] = [sourceOf(query), query.need("id")];
        const from = query.text("baselineSource");
        const baseline = query.text("baseline");
        query.done();
        return this.#evals.view(
          source,
          id,
          baseline === undefined
            ? undefined
            : {
                source: from === undefined ? source : sources.get(from),
                id: baseline,
              },
        );
      },
      desks: async (query) => {
        query.done();
        return withStates(sources, { rows: await this.#desks() });
      },
      desk: async (query) => {
        const [source, name] = [sourceOf(query), query.need("name")];
        query.done();
        return deskView(source, name, this.#clock);
      },
      orders: async (query) => {
        const [source, name] = [sourceOf(query), query.need("name")];
        const cursor = query.text("cursor");
        const refused = query.flag("refused");
        query.done();
        return orders(sources, source, name, cursor, refused);
      },
      order: async (query) => {
        const [source, name] = [sourceOf(query), query.need("name")];
        const seq = query.seq("seq") ?? 0;
        query.done();
        return orderView(source, name, seq);
      },
      journals: async (query) => {
        query.done();
        return { rows: sources.all.map((source) => source.info) };
      },
      journal: async (query) => {
        const source = sourceOf(query);
        const [stream, cursor] = [query.text("stream"), query.seq("cursor")];
        query.done();
        return journalView(source, stream, cursor, this.#verifier.last(source));
      },
      record: async (query) => {
        const [source, seq] = [sourceOf(query), query.seq("seq") ?? 0];
        query.done();
        return recordView(source, seq);
      },
    };
    return new Map(Object.entries(routes));
  }

  async #status(): Promise<Status> {
    const { questions, more, desks } = await this.#waiting();
    return {
      version: 1,
      by: this.#by,
      demo: this.#isDemo(),
      states: this.#sources.roots,
      sources: this.#sources.all.map((source) => source.info),
      waiting: questions.length + more,
      stopped: desks.filter((desk) => desk.kill.engaged).length,
    };
  }

  async #desks(): Promise<readonly DeskRow[]> {
    const rows: DeskRow[] = [];
    for (const source of this.#sources.all) {
      if (source.isReady) rows.push(...(await deskRows(source)));
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async #waiting(): Promise<Waiting> {
    const questions: Question[] = [];
    let candidates = 0;
    for (const source of this.#sources.all) {
      if (!source.isReady) continue;
      const left = MAX_QUESTIONS - questions.length;
      questions.push(
        ...(await this.#runs.questions(source, left)),
        ...(await this.#guard.questions(source, left)),
      );
      candidates +=
        source.projection.asking.size + source.projection.guardAsks.size;
    }
    questions.sort((a, b) => a.askedAt - b.askedAt);
    const shown = questions.slice(0, MAX_QUESTIONS);
    const locked = await this.#guard.lockouts(this.#sources);
    return {
      questions: shown,
      // Below the cap everything was looked at, and what is not shown does not
      // wait any more.
      more:
        questions.length < MAX_QUESTIONS
          ? 0
          : Math.max(0, candidates - shown.length),
      absent: [...absentOf(this.#sources), ...locked.absent],
      lockouts: locked.rows,
      desks: (await this.#desks()).filter(
        ({ kill, problem }) =>
          kill.engaged || kill.requested !== undefined || problem !== undefined,
      ),
    };
  }
}

// A list says which journals are not in it, so a missing row is never taken
// for a thing that did not happen.
function absentOf(sources: Sources): readonly string[] {
  return sources.all
    .filter((source) => !source.isReady)
    .map(({ info }) =>
      info.problem === undefined
        ? `${info.dir}: ${info.indexed} of ${info.records} records are indexed`
        : `${info.dir}: ${info.problem}`,
    );
}

function withStates<T>(sources: Sources, page: Page<T>): Page<T> {
  return { ...page, absent: absentOf(sources) };
}
