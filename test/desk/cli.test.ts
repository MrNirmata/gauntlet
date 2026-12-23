import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { runCommand } from "../../src/base/command.ts";
import { digest, isRecord } from "../../src/base/json.ts";
import { deskCommands } from "../../src/desk/cli.ts";
import { decodeDeskEvent } from "../../src/desk/events.ts";
import { DESK_TOOLS } from "../../src/desk/tools.ts";
import { openFileJournal } from "../../src/journal/index.ts";
import { HOUR_MS, loadDataset, writeDataset } from "../../src/market/index.ts";
import {
  fileLoader,
  loadPolicy,
  loadTests,
  runTests,
} from "../../src/policy/index.ts";
import { FakeExchange, recorded } from "./fake-exchange.ts";
import { bundleFor, deskConfig } from "./support.ts";
import { START } from "./world.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const EXAMPLES = path.join(ROOT, "examples/desk");
const LIMITS = path.join(EXAMPLES, "limits.json");
const CONFIG = path.join(EXAMPLES, "momentum.json");

let dir = "";
const clock = new VirtualClock(START + 20_000);
const exchange = new FakeExchange(clock);

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "desk-cli-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

type Ran = {
  readonly code: number;
  readonly out: string;
  readonly err: string;
};

function start(
  args: readonly string[],
  pipes: { stdin?: PassThrough; stdout?: PassThrough } = {},
) {
  const commands = deskCommands({
    fetch: exchange.fetch,
    WebSocket: exchange.WebSocket,
    stdin: () => pipes.stdin ?? new PassThrough(),
    stdout: () => pipes.stdout ?? new PassThrough(),
  });
  const command = commands.find((item) => item.path[1] === args[0]);
  if (command === undefined) throw new Error(`no command ${args[0]}`);
  const stop = new AbortController();
  let out = "";
  let err = "";
  const done = runCommand(command, ["desk", ...args], {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    cwd: dir,
    env: {},
    signal: stop.signal,
    clock,
  }).then((code): Ran => ({ code, out, err }));
  return { done, stop, text: () => out };
}

const run = (...args: string[]): Promise<Ran> => start(args).done;

// Moves the clock until something has happened. Files are written in real time,
// so each step gives them a moment of it.
async function until(happened: () => boolean): Promise<void> {
  for (let step = 0; !happened(); step += 1) {
    if (step > 2000) throw new Error("it takes too long");
    exchange.tick();
    await new Promise((resolve) => setTimeout(resolve, 2));
    await clock.advance(100);
  }
}

async function ending(started: { readonly done: Promise<Ran> }): Promise<Ran> {
  let ran: Ran | undefined;
  started.done.then((value) => {
    ran = value;
  });
  await until(() => ran !== undefined);
  return started.done;
}

describe("desk replay, explain, and report", () => {
  const replay = (...more: string[]) =>
    run(
      "replay",
      CONFIG,
      "--limits",
      LIMITS,
      "--synthetic",
      "1000",
      "--from",
      "780",
      "--to",
      "860",
      "--json",
      ...more,
    );

  it("prints the same head for the same seed, and explains an order", async () => {
    const first = await replay("--journal", "replay");
    expect(first.err).toBe("");
    expect(first.code).toBe(0);
    const value = JSON.parse(first.out);
    expect(JSON.parse((await replay()).out)).toEqual(value);
    const other = JSON.parse((await replay("--seed", "2")).out);
    expect(other.head.hash).not.toBe(value.head.hash);

    const report = await run(
      "report",
      "momentum",
      "--journal",
      "replay",
      "--json",
    );
    expect(JSON.parse(report.out)).toEqual(value.report);
    expect(value.report.account.unexplained).toBe("0");
    expect(value.report.account.fills).toBeGreaterThan(0);
    const text = await run("report", "momentum", "--journal", "replay");
    for (const word of ["spread", "impact", "fee", "funding", "drawdown"]) {
      expect(text.out).toContain(word);
    }

    const status = await run("status", CONFIG, "--journal", "replay", "--json");
    const { positions, stage, lastBar } = JSON.parse(status.out);
    expect(stage).toBe("paper");
    expect(Object.keys(positions).length).toBeGreaterThan(0);

    const [symbol] = Object.keys(positions);
    const ids = await clientIds("replay");
    const id = ids.find((item) => item.includes(`/${symbol}/`));
    expect(id).toBeDefined();
    const explained = await run("explain", id as string, "--journal", "replay");
    expect(explained.code).toBe(0);
    const names = explained.out
      .split("\n")
      .map((line) => line.split(/ {2,}/).find((part) => part !== ""));
    for (const name of [
      "order",
      "data",
      "quote",
      "target",
      "goal",
      "risk",
      "passed",
      "fill",
      "cost",
      "ended",
    ]) {
      expect(names, name).toContain(name);
    }
    const whole = JSON.parse(
      (await run("explain", id as string, "--journal", "replay", "--json")).out,
    );
    // The same order by the name the venue gave it.
    const [fill] = whole.fills;
    const again = await run(
      "explain",
      fill.orderId,
      "--journal",
      "replay",
      "--json",
    );
    expect(JSON.parse(again.out)).toEqual(whole);
    expect(lastBar).toBeGreaterThan(0);
  });

  it("does not write over a journal that is there", async () => {
    await replay("--journal", "twice");
    const second = await replay("--journal", "twice");
    expect(second.code).toBe(2);
    expect(second.err).toMatch(/has records already/);
  });

  it("says what is missing", async () => {
    const none = await run("replay", CONFIG, "--limits", LIMITS);
    expect(none).toMatchObject({ code: 2 });
    expect(none.err).toMatch(/--data or --synthetic/);
    const gone = await run("report", "x", "--journal", "nowhere");
    expect(gone).toMatchObject({ code: 2 });
    const unknown = await run("explain", "x", "--journal", "replay");
    expect(unknown.err).toMatch(/has no order x/);
    const both = await run("report", "nobody", "--journal", "replay");
    expect(both.err).toMatch(/has no desk:nobody/);
  });
});

async function clientIds(journal: string): Promise<string[]> {
  const opened = await openFileJournal(path.join(dir, journal), {
    readOnly: true,
  });
  const ids: string[] = [];
  for (const stream of opened.streams("desk:")) {
    for await (const record of opened.read({ stream, types: ["order"] })) {
      const event = decodeDeskEvent(record);
      if (event.type === "order") ids.push(event.order.clientId);
    }
  }
  await opened.close();
  return ids;
}

describe("the stage from the command line", () => {
  it("does not move on the bundles of the shipped study, which did not pass", async () => {
    const evidence = path.join(
      ROOT,
      "studies/hyperliquid-1h/results/bundles/ts-momentum.json",
    );
    const { createdAt } = JSON.parse(await readFile(evidence, "utf8"));
    const later = new VirtualClock(createdAt + HOUR_MS);
    const [command] = deskCommands({
      fetch: exchange.fetch,
      WebSocket: exchange.WebSocket,
      stdin: () => new PassThrough(),
      stdout: () => new PassThrough(),
    }).filter((item) => item.path[1] === "promote");
    let out = "";
    const code = await runCommand(
      command as NonNullable<typeof command>,
      [
        "desk",
        "promote",
        CONFIG,
        "--journal",
        "stages",
        "--evidence",
        evidence,
        "--by",
        "ann",
        "--reason",
        "I like it",
        "--json",
      ],
      {
        stdout: (text) => {
          out += text;
        },
        stderr: () => {},
        cwd: dir,
        env: {},
        signal: new AbortController().signal,
        clock: later,
      },
    );
    expect(code).toBe(1);
    const { problems, changed } = JSON.parse(out);
    expect(changed).toBe(false);
    // The strategy, the parameters, the data, and the digest are right.
    expect(problems.map((item: { check: string }) => item.check)).toEqual([
      "passed",
    ]);
  });
});

describe("the examples", () => {
  it("have a policy whose tests pass and notice every change to it", () => {
    const file = path.join(EXAMPLES, "agents.policy");
    const loaded = loadPolicy(file, fileLoader());
    if (!loaded.ok) throw new Error("it does not compile");
    const { policy } = loaded;
    expect(loaded.diagnostics).toEqual([]);
    const { tests, diagnostics } = loadTests(
      path.join(EXAMPLES, "agents.test.policy"),
      fileLoader(),
      policy,
    );
    expect(diagnostics).toEqual([]);
    const report = runTests(policy, tests);
    expect(report.results.filter((item) => !item.ok)).toEqual([]);
    expect(report.results.length).toBe(16);
    expect(report.uncovered).toEqual([]);
    expect(report.mutation?.total).toBe(13);
    expect(report.mutation?.survivors).toEqual([]);
  });

  it("list the tools that there are", async () => {
    const text = await readFile(
      path.join(EXAMPLES, "agents.tools.json"),
      "utf8",
    );
    expect(JSON.parse(text)).toEqual(
      DESK_TOOLS.map(({ name, effect }) => ({ name, effect })),
    );
  });

  it("name the dataset that is in the repository", () => {
    const { files } = loadDataset(
      path.join(ROOT, "data/hyperliquid-1h"),
    ).manifest;
    return readFile(CONFIG, "utf8").then((text) => {
      expect(text).toContain(digest(files));
    });
  });
});

describe("a live desk from the command line", () => {
  let live: string[] = [];
  let config = "";
  let evidence = "";

  beforeAll(async () => {
    const data = recorded();
    writeDataset(path.join(dir, "data"), {
      name: "flat",
      source: "test",
      intervalMs: HOUR_MS,
      asOf: START,
      candles: [...data.candles.values()].map((series) => ({
        ...series,
        trades: new Float64Array(series.length).fill(1),
      })),
      funding: [...data.funding.values()].map((series) => ({
        ...series,
        premium: new Float64Array(series.length),
      })),
    });
    const { manifest } = loadDataset(path.join(dir, "data"));
    const written = deskConfig({
      dataset: digest(manifest.files),
      strategy: {
        name: "reversal",
        params: { lookback: 1, volatilityWindow: 2, every: 1 },
        firstBar: 2,
      },
    });
    config = path.join(dir, "desk.json");
    await writeFile(
      config,
      JSON.stringify({
        ...written,
        execution: {
          ...written.execution,
          maxTargetAgeMs: "30m",
          retryMs: "10s",
        },
        promotion: {
          ...written.promotion,
          maxEvidenceAgeMs: "90d",
          minShadowMs: "1d",
        },
      }),
    );
    evidence = path.join(dir, "bundle.json");
    const { digest: _, ...bundle } = bundleFor(written, START, {
      dataset: {
        name: manifest.name,
        source: manifest.source,
        intervalMs: manifest.intervalMs,
        symbols: manifest.symbols,
        from: manifest.from,
        to: manifest.to,
        rows: manifest.rows,
        files: manifest.files,
      },
    });
    await writeFile(
      evidence,
      JSON.stringify({ ...bundle, digest: digest(bundle) }),
    );
    live = ["--data", "data", "--limits", LIMITS, "--by", "ann"];
  });

  it("runs in shadow after a promotion, and not on paper", async () => {
    const promoted = await run(
      "promote",
      config,
      "--journal",
      "live",
      "--evidence",
      evidence,
      "--by",
      "ann",
      "--reason",
      "try it",
    );
    expect(promoted).toMatchObject({
      code: 0,
      out: "stage  research to shadow\n",
    });
    const paper = await run("paper", config, "--journal", "live", ...live);
    expect(paper.code).toBe(1);
    expect(paper.err).toMatch(/at shadow, and this runs one at paper/);

    const running = start(["run", config, "--journal", "live", ...live]);
    await until(() => running.text().includes("shadow: "));
    running.stop.abort();
    const { code, out, err } = await ending(running);
    expect(err).not.toMatch(/error/);
    expect(code).toBe(0);
    expect(out).toMatch(/opened by ann on paper/);
    expect(out).toMatch(/bar 2025-01-01T12:00:00.000Z shadow: /);

    const down = await run(
      "demote",
      config,
      "--journal",
      "live",
      "--to",
      "research",
      "--by",
      "ann",
      "--reason",
      "enough",
    );
    expect(down.out).toBe("stage  shadow to research\n");
  });

  it("refuses data that is not that of the desk file", async () => {
    const other = await run("run", CONFIG, "--journal", "x", ...live);
    expect(other.code).toBe(2);
    expect(other.err).toMatch(/not the dataset of the desk file/);
  });

  it("serves an agent, and cancels what rests when the agent leaves", async () => {
    const policy = path.join(dir, "all.policy");
    await writeFile(policy, 'policy "all"\ndefault allow\n');
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let heard = "";
    stdout.on("data", (chunk: Buffer) => {
      heard += chunk.toString();
    });
    const args = ["mcp", "--agent", "scout", "--policy", policy];
    const serve = start([...args, "--journal", "agents", ...live], {
      stdin,
      stdout,
    });
    const send = (id: number, method: string, params: object) =>
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    const answered = (count: number) => () => heard.split("\n").length > count;
    send(1, "initialize", { protocolVersion: "2025-11-25" });
    send(2, "tools/call", {
      name: "propose_order",
      arguments: {
        client_id: "rest",
        symbol: "AAA",
        side: "buy",
        size: "10",
        price: "99",
        time_in_force: "gtc",
        reduce_only: false,
      },
    });
    await until(answered(2));
    const answers = heard
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(answers[1].result.structuredContent).toMatchObject({
      status: "open",
    });
    stdin.end();
    expect((await ending(serve)).code).toBe(0);
    // The answer on stdout is the protocol and nothing else.
    expect(serve.text()).toBe("");
    const told = await run("explain", "rest", "--journal", "agents", "--json");
    const value = JSON.parse(told.out);
    expect(value.ended.ending).toBe("cancelled");
    expect(value.order.policy.effect).toBe("allow");
    expect(isRecord(value.reference)).toBe(true);
    const report = await run("report", "agents", "--journal", "agents");
    expect(report.out).not.toMatch(/^stage/m);
    expect(report.out).toMatch(/1 written, 1 approved, 0 refused/);
  });

  it("does not give an agent a clean session for starting its server again", async () => {
    const policy = path.join(dir, "clean.policy");
    await writeFile(
      policy,
      `policy "clean"
rule order {
  when tool == "propose_order" and tainted
  deny "it has read something"
}
default allow
`,
    );
    const serveOnce = async (name: string, args: object, more: string[]) => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      let heard = "";
      stdout.on("data", (chunk: Buffer) => {
        heard += chunk.toString();
      });
      const serve = start(
        [
          ...["mcp", "--agent", "scout", "--policy", policy, ...more],
          ...["--journal", "again", ...live],
        ],
        { stdin, stdout },
      );
      const send = (id: number, method: string, params: object) =>
        stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
        );
      send(1, "initialize", { protocolVersion: "2025-11-25" });
      send(2, "tools/call", { name, arguments: args });
      await until(() => heard.split("\n").length > 2);
      stdin.end();
      expect((await ending(serve)).code).toBe(0);
      return heard;
    };
    const order = {
      ...{ client_id: "o", symbol: "AAA", side: "buy", size: "10" },
      ...{ price: "99", time_in_force: "ioc", reduce_only: false },
    };
    await serveOnce("read_market", {}, []);
    const again = await serveOnce("propose_order", order, []);
    expect(again).toContain("it has read something");
    const other = ["--session", "new"];
    const fresh = await serveOnce("propose_order", order, other);
    expect(fresh).not.toContain("it has read something");
  });
});
