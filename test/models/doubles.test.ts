import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GauntletError,
  isGauntletError,
  Prng,
  parseJson,
  VirtualClock,
} from "../../src/base/index.ts";
import {
  applyFault,
  collect,
  FAULTS,
  type FaultKind,
  FaultyModel,
  type Injection,
  type ModelEvent,
  type ModelRequest,
  RecordingModel,
  ReplayModel,
  requestKey,
  ScriptedModel,
  type ToolCallPart,
} from "../../src/models/index.ts";
import { randomObject } from "./random-json.ts";
import { REQUEST } from "./wire-server.ts";

const RAW = '{"path": "a.txt", "n": 1.0}';
const asking = (text: string): ModelRequest => ({
  ...REQUEST,
  messages: [{ role: "user", content: [{ type: "text", text }] }],
});

describe("ScriptedModel", () => {
  it("streams what it generates, in pieces that keep pairs whole", async () => {
    const reply = { text: "a🙂b🙂", calls: [{ name: "move", args: RAW }] };
    const whole = await new ScriptedModel([reply]).generate(REQUEST);
    const events: ModelEvent[] = [];
    const model = new ScriptedModel([reply], { chunkChars: 1 });
    for await (const event of model.stream(REQUEST)) events.push(event);
    const texts = events.flatMap((e) => (e.type === "text" ? [e.text] : []));
    expect(texts).toEqual(["a", "🙂", "b", "🙂"]);
    expect(events.at(-1)).toEqual({ type: "done", response: whole });
  });

  it("puts a fault in the call that was named and in no other", async () => {
    const clock = new VirtualClock();
    const model = new ScriptedModel(
      Array.from({ length: 4 }, (_, n) => ({ text: `reply ${n + 1}` })),
      {
        faults: {
          1: { type: "error", error: new GauntletError("unavailable", "no") },
          2: { type: "cut", afterEvents: 1 },
          3: { type: "slow", eventMs: 40, clock },
        },
      },
    );
    await expect(model.generate(REQUEST)).rejects.toThrowError("no");
    const seen: ModelEvent[] = [];
    await expect(
      (async () => {
        for await (const event of model.stream(REQUEST)) seen.push(event);
      })(),
    ).rejects.toThrowError(/ended before/);
    expect(seen).toEqual([{ type: "text", text: "reply 2" }]);
    let slow = false;
    const third = model.generate(REQUEST).then(() => {
      slow = true;
    });
    await clock.advance(79);
    expect(slow).toBe(false);
    await clock.advance(1);
    await third;
    expect((await model.generate(REQUEST)).content).toEqual([
      { type: "text", text: "reply 4" },
    ]);
  });

  it("fails when the script is over", async () => {
    const model = new ScriptedModel([]);
    await expect(model.generate(REQUEST)).rejects.toThrowError(
      /call 1, and the script has 0/,
    );
  });
});

describe("cassettes", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "gauntlet-cassette-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("replays each answer to a repeated request in turn, byte for byte", async () => {
    const odd = '{"a":1,"a":2.0}\u2028\uD83D';
    const live = new ScriptedModel([
      { calls: [{ name: "move", args: odd }] },
      { text: "second" },
    ]);
    const recorder = new RecordingModel(live, { dir, secrets: [] });
    const first = await collect(recorder, REQUEST);
    const second = await recorder.generate(REQUEST);
    const replay = new ReplayModel({ id: live.id, dir });
    expect(await replay.generate(REQUEST)).toEqual(first);
    expect(await collect(replay, REQUEST)).toEqual(second);
    await expect(replay.generate(REQUEST)).rejects.toThrowError(
      /recorded 2 times and is asked for once more/,
    );
  });

  it("is strict about a miss, unless there is a client to ask", async () => {
    const strict = new ReplayModel({ id: "x/y", dir });
    await expect(collect(strict, REQUEST)).rejects.toThrowError(
      expect.objectContaining({ code: "not-found" }),
    );
    const onMiss = new ScriptedModel([{ text: "live" }]);
    const open = new ReplayModel({ id: "x/y", dir, onMiss });
    expect((await open.generate(REQUEST)).content).toEqual([
      { type: "text", text: "live" },
    ]);
  });

  it("starts a cassette over when it is recorded again", async () => {
    for (const text of ["old", "new"]) {
      await new RecordingModel(new ScriptedModel([{ text }]), {
        dir,
        secrets: [],
      }).generate(REQUEST);
    }
    const replay = new ReplayModel({ id: "scripted/model", dir });
    expect((await replay.generate(REQUEST)).content).toEqual([
      { type: "text", text: "new" },
    ]);
    await expect(replay.generate(REQUEST)).rejects.toThrowError(/1 times/);
  });

  it("keeps every answer of calls that run side by side", async () => {
    const recorder = new RecordingModel(
      new ScriptedModel((_, call) => ({ text: `${call}` })),
      { dir, secrets: [] },
    );
    await Promise.all(
      Array.from({ length: 20 }, () => recorder.generate(REQUEST)),
    );
    const replay = new ReplayModel({ id: recorder.id, dir });
    const texts = new Set<string>();
    for (let n = 0; n < 20; n += 1) {
      texts.add(JSON.stringify((await replay.generate(REQUEST)).content));
    }
    expect(texts.size).toBe(20);
  });

  it("keys on what is sent and not on metadata or key order", () => {
    const key = requestKey("a/b", { ...REQUEST, metadata: { run: "1" } });
    const { messages, tools, maxOutputTokens } = REQUEST;
    expect(requestKey("a/b", { maxOutputTokens, tools, messages })).toBe(key);
    const others = [
      requestKey("a/c", REQUEST),
      requestKey("a/b", { ...REQUEST, seed: 1 }),
      requestKey("a/b", { ...REQUEST, temperature: 0 }),
      requestKey("a/b", { ...REQUEST, maxOutputTokens: 99 }),
      requestKey("a/b", { ...REQUEST, tools: [] }),
      requestKey("a/b", asking("go ")),
      requestKey("a/b", asking("\uD83D")),
      requestKey("a/b", asking("\uD83E")),
    ];
    expect(new Set([key, ...others]).size).toBe(others.length + 1);
  });

  it("writes no secret, in the request, the answer or a file name", async () => {
    const secret = 'hunter2 "quoted"';
    const shaped = "sk-ant-abcdefghijklmnop0123";
    const recorder = new RecordingModel(
      new ScriptedModel([
        {
          text: `it is ${secret}`,
          calls: [
            { name: "move", args: { path: secret, key: shaped } },
            { name: "login", args: { user: "me", password: "unlisted" } },
          ],
        },
      ]),
      { dir, secrets: [secret] },
    );
    const request = asking(`${secret} ${shaped}`);
    const live = await recorder.generate(request);
    expect(JSON.stringify(live)).toContain("hunter2");
    const files = await readdir(dir);
    expect(files).toEqual([`${requestKey(recorder.id, request)}.json`]);
    const file = path.join(dir, files[0] ?? "");
    const text = await readFile(file, "utf8");
    expect(text).not.toMatch(/hunter2|sk-ant|unlisted/);
    expect(JSON.parse(text).redacted).toBe(true);
    expect((await stat(file)).mode & 0o077).toBe(0);
    // The arguments are still the same JSON around the gap.
    const replay = new ReplayModel({ id: recorder.id, dir });
    const [, call] = (await replay.generate(request)).content;
    expect(call).toMatchObject({
      rawArguments: '{"path":"[redacted]","key":"[redacted]"}',
    });
  });

  it("hides a secret nobody listed, by its shape or its name", async () => {
    const recorder = new RecordingModel(
      new ScriptedModel([
        {
          text: "Authorization: Bearer abcdefgh12345678 and ghp_abcdefghijklmnop",
        },
      ]),
      { dir, secrets: [] },
    );
    const request: ModelRequest = {
      ...asking("clone https://me:pa55word@example.com/repo"),
      tools: [
        {
          name: "login",
          description: "",
          inputSchema: {
            properties: { password: { default: "x" } },
            token: "plainword",
          },
        },
      ],
    };
    await recorder.generate(request);
    const [name] = await readdir(dir);
    const text = await readFile(path.join(dir, name ?? ""), "utf8");
    expect(text).not.toMatch(/abcdefgh|pa55word|plainword/);
    expect(JSON.parse(text)).toMatchObject({
      redacted: true,
      // A schema that has a property of that name keeps it.
      request: {
        tools: [
          { inputSchema: { properties: { password: { default: "x" } } } },
        ],
      },
    });
  });

  it("refuses a secret too short to look for", () => {
    const inner = new ScriptedModel([]);
    expect(
      () => new RecordingModel(inner, { dir, secrets: ["abc"] }),
    ).toThrowError(/shorter than 8/);
  });

  it("does not take a damaged file for a miss", async () => {
    const onMiss = new ScriptedModel([{ text: "live" }]);
    const file = path.join(dir, `${requestKey("x/y", REQUEST)}.json`);
    for (const text of ["", "{", "{}", '{"format":1}', "[]"]) {
      await writeFile(file, text);
      const replay = new ReplayModel({ id: "x/y", dir, onMiss });
      await expect(replay.generate(REQUEST), text).rejects.toThrowError(
        expect.objectContaining({ code: "corrupt" }),
      );
    }
    expect(onMiss.calls).toBe(0);
  });
});

const KINDS = Object.keys(FAULTS) as FaultKind[];
const parses = (raw: string): boolean => {
  try {
    parseJson(raw);
    return true;
  } catch (error) {
    if (isGauntletError(error)) return false;
    throw error;
  }
};

describe("FaultyModel", () => {
  const call: ToolCallPart = {
    type: "tool-call",
    id: "c",
    name: "move",
    rawArguments: RAW,
  };

  it.each(KINDS)("breaks arguments the way the label %s says", (kind) => {
    let applied = 0;
    for (let seed = 0; seed < 300; seed += 1) {
      const prng = new Prng(seed);
      const rawArguments = randomObject(prng, { duplicates: false }).trim();
      if (!parses(rawArguments)) continue;
      const part = { ...call, rawArguments };
      const after = applyFault(kind, part, REQUEST, prng);
      if (!after) {
        // Only an object without a key has nothing to repeat or change.
        expect(parseJson(rawArguments)).toEqual({});
        continue;
      }
      applied += 1;
      const label = `seed ${seed}: ${rawArguments} -> ${after.rawArguments}`;
      expect(parses(after.rawArguments), label).toBe(FAULTS[kind].parses);
      if (kind === "repeated-call") expect(after, label).toEqual(part);
      else expect(after, label).not.toEqual(part);
      if (kind === "unknown-tool") {
        expect(REQUEST.tools.map((tool) => tool.name)).not.toContain(
          after.name,
        );
      }
    }
    expect(applied).toBeGreaterThan(100);
  });

  it("leaves arguments alone that the model broke itself", () => {
    for (const rawArguments of ['{"a":1,}', "", "[]", '{"a":1,"a":1}']) {
      for (const kind of KINDS) {
        const part = { ...call, rawArguments };
        expect(applyFault(kind, part, REQUEST, new Prng(1))).toBeUndefined();
      }
    }
  });

  const reply = {
    calls: [
      { name: "move", args: RAW },
      { name: "move", args: RAW },
    ],
  };
  const faulty = (seed: number, rate: number, injected: Injection[]) =>
    new FaultyModel(new ScriptedModel(() => reply), {
      seed,
      rate,
      onInject: (injection) => injected.push(injection),
    });

  it("gives a request the same faults in any order of calls", async () => {
    const requests = Array.from({ length: 30 }, (_, n) => asking(`task ${n}`));
    const run = async (order: readonly ModelRequest[]) => {
      const injected: Injection[] = [];
      const model = faulty(3, 0.5, injected);
      const seen = new Map<string, unknown>();
      // The script numbers its calls, so only the arguments are compared.
      for (const request of order) {
        const { content } = await model.generate(request);
        seen.set(
          requestKey(model.id, request),
          content.map((part) =>
            part.type === "tool-call" ? [part.name, part.rawArguments] : part,
          ),
        );
      }
      return { seen, count: injected.length };
    };
    const forward = await run(requests);
    const backward = await run([...requests].reverse());
    expect(backward.count).toBe(forward.count);
    for (const [key, value] of forward.seen) {
      expect(backward.seen.get(key)).toEqual(value);
    }
  });

  it("labels every difference and nothing else", async () => {
    const kinds = new Set<FaultKind>();
    for (let seed = 0; seed < 200; seed += 1) {
      const injected: Injection[] = [];
      const response = await collect(faulty(seed, 0.5, injected), REQUEST);
      const clean = (await new ScriptedModel([reply]).generate(REQUEST))
        .content;
      const labels = new Map(injected.map((item) => [item.callId, item]));
      expect(labels.size, `seed ${seed}`).toBe(injected.length);
      for (const part of response.content) {
        if (part.type !== "tool-call") continue;
        const label = labels.get(part.id);
        if (label) expect(part, `seed ${seed}`).toEqual(label.after);
        else expect(clean, `seed ${seed}`).toContainEqual(part);
      }
      for (const item of injected) kinds.add(item.kind);
    }
    expect([...kinds].sort()).toEqual([...KINDS].sort());
  });

  it("breaks about the share of calls it is asked to", async () => {
    const injected: Injection[] = [];
    const model = faulty(1, 0.2, injected);
    for (let n = 0; n < 1000; n += 1) await model.generate(asking(`${n}`));
    // 2000 calls at 0.2: five standard deviations are 89.
    expect(Math.abs(injected.length - 400)).toBeLessThan(90);
  });
});
