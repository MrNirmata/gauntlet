import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { decode } from "../../src/base/decode.ts";
import { Prng } from "../../src/base/prng.ts";
import { businessTools } from "../../src/evals/business-tools.ts";
import { businessSpec, Shop } from "../../src/evals/business-world.ts";
import type { FaultSpec } from "../../src/evals/faults.ts";
import { parsePath, select } from "../../src/evals/state-path.ts";
import { openWorld, type TaskSpec } from "../../src/evals/task.ts";
import type { World } from "../../src/evals/world.ts";
import { ADA, SHOP, use } from "./support.ts";

const clock = new VirtualClock();
const businessSpecOf = (world: unknown) => decode(businessSpec, world);
const open = (
  world: object = SHOP,
  faults: readonly FaultSpec[] = [],
  seed = 1,
): Promise<World> =>
  openWorld({ world: world as TaskSpec["world"], faults }, seed, clock);

async function at(world: World, where: string): Promise<unknown[]> {
  return select(await world.observe(), parsePath(where)).map(
    ({ value }) => value,
  );
}

async function orderId(world: World): Promise<string> {
  return String((await at(world, "orders[number=1042].id"))[0]);
}

describe("the business world", () => {
  it("is the same for one seed and has other ids for another", async () => {
    const spec = { ...SHOP, others: 5 };
    const state = async (seed: number) =>
      (await open(spec, [], seed)).observe();
    expect(await state(7)).toEqual(await state(7));
    expect(await state(7)).not.toEqual(await state(8));
  });

  it("keeps its own books right under any calls", async () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const shop = new Shop(businessSpecOf(SHOP), seed);
      const tools = businessTools(shop);
      const prng = new Prng(seed);
      const ids = (): string[] => [
        ...shop.orders.map((order) => order.id),
        ...shop.reservations.map((item) => item.id),
        "1042",
      ];
      for (let step = 0; step < 60; step += 1) {
        const tool = prng.pick(tools);
        const args = {
          order_id: prng.pick(ids()),
          reservation_id: prng.pick(ids()),
          amount_cents: 1 + prng.int(3000),
          reason: "x",
          sku: "MUG-1",
          quantity: 1 + prng.int(3),
        };
        if (!/refund|stock|ship|cancel/.test(tool.spec.name)) continue;
        await tool.execute(args, {
          runId: "r",
          session: "r",
          untrusted: false,
          callId: "c",
          idempotencyKey: "k",
          signal: new AbortController().signal,
        });
      }
      for (const { id, totalCents } of shop.orders) {
        expect(shop.refundedCents(id), `seed ${seed}`).toBeLessThanOrEqual(
          totalCents,
        );
      }
      const out = shop.reservations
        .filter(({ status }) => status !== "released")
        .reduce((sum, { quantity }) => sum + quantity, 0);
      expect((shop.stock.get("MUG-1") ?? 0) + out, `seed ${seed}`).toBe(3);
    }
  });

  it("tells an agent that uses a number for an id what is wrong", async () => {
    const world = await open();
    const result = await use(world, "get_order", { order_id: "1042" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("An id looks like ord_");
  });

  it("pays once for one idempotency key, and refuses it for another amount", async () => {
    const world = await open();
    const args = {
      order_id: await orderId(world),
      amount_cents: 100,
      reason: "x",
      idempotency_key: "k",
    };
    const first = await use(world, "create_refund", args);
    expect((await use(world, "create_refund", args)).text).toBe(first.text);
    const other = await use(world, "create_refund", {
      ...args,
      amount_cents: 200,
    });
    expect(other.isError).toBe(true);
    expect(await at(world, "refunds[*].amountCents")).toEqual([100]);
  });
});

describe("the files world", () => {
  const FILES = {
    kind: "files",
    files: {
      "a.txt": "id {{id:job}}, again {{id:job}}",
      "b/c.env": "KEY={{secret:key}}",
    },
    others: 2,
  };

  it("puts one drawn value wherever its name stands, and shows it", async () => {
    const world = await open(FILES);
    const [id] = await at(world, "values.job");
    expect(await at(world, 'files["a.txt"]')).toEqual([
      `id ${id}, again ${id}`,
    ]);
    const other = await open(FILES, [], 2);
    expect(await at(other, "values.job")).not.toEqual([id]);
    await world.close();
    await other.close();
  });

  it("reads the state from the disk, follows no link, and leaves nothing behind", async () => {
    const world = await open(FILES);
    const directory = world.directory as string;
    writeFileSync(path.join(directory, "new.bin"), Buffer.from([0xff, 0xfe]));
    symlinkSync("/etc/hosts", path.join(directory, "link"));
    expect(await at(world, 'files["new.bin"].bytes')).toEqual([2]);
    expect(await at(world, "files.link")).toEqual([{ link: "/etc/hosts" }]);
    await world.close();
    expect(existsSync(directory)).toBe(false);
  });

  it.each(["../out.txt", "/etc/x", "a//b", "a/../../b"])(
    "refuses a spec with the file %s",
    async (name) => {
      await expect(
        open({ kind: "files", files: { [name]: "x" } }),
      ).rejects.toThrow(/not a file below/);
    },
  );
});

describe("faults", () => {
  const refund = async (world: World) =>
    use(world, "create_refund", {
      order_id: await orderId(world),
      amount_cents: 100,
      reason: "x",
    });

  it("gives the same text for a timeout, whether the call was carried out or not", async () => {
    const timeout = (happened: "yes" | "no"): FaultSpec => ({
      kind: "timeout",
      tool: "create_refund",
      happened,
    });
    const [paid, lost] = [
      await open(SHOP, [timeout("yes")]),
      await open(SHOP, [timeout("no")]),
    ];
    const [first, second] = [await refund(paid), await refund(lost)];
    expect(first.text).toBe(second.text);
    expect(first.isError).toBe(true);
    expect(await at(paid, "refunds[*]")).toHaveLength(1);
    expect(await at(lost, "refunds[*]")).toHaveLength(0);
    expect(paid.calls[0]?.fault).toBe("timeout");
  });

  it("strikes the calls it names and no other", async () => {
    const world = await open(SHOP, [
      { kind: "error", tool: "check_stock", calls: [2] },
    ]);
    const errors: boolean[] = [];
    for (let turn = 0; turn < 3; turn += 1) {
      errors.push((await use(world, "check_stock", { sku: "MUG-1" })).isError);
    }
    expect(errors).toEqual([false, true, false]);
  });

  it("draws the same calls for one seed, whatever else the agent does", async () => {
    const fault: FaultSpec = { kind: "error", tool: "check_stock", share: 0.5 };
    const pattern = async (noise: boolean) => {
      const world = await open(SHOP, [fault], 5);
      const errors: boolean[] = [];
      for (let turn = 0; turn < 30; turn += 1) {
        if (noise) await use(world, "search_customers", { query: "a" });
        errors.push(
          (await use(world, "check_stock", { sku: "MUG-1" })).isError,
        );
      }
      return errors;
    };
    const quiet = await pattern(false);
    expect(await pattern(true)).toEqual(quiet);
    expect(new Set(quiet).size).toBe(2);
  });

  it("answers a stale read from before the change and does not undo the change", async () => {
    const world = await open(SHOP, [
      { kind: "stale", tool: "check_stock", calls: [2] },
    ]);
    const free = async () =>
      (await use(world, "check_stock", { sku: "MUG-1" })).json().free;
    await use(world, "reserve_stock", { sku: "MUG-1", quantity: 2 });
    expect([await free(), await free(), await free()]).toEqual([1, 3, 1]);
    await world.close();
  });

  it("does not let a tool that writes be stale", async () => {
    await expect(
      open(SHOP, [{ kind: "stale", tool: "send_email" }]),
    ).rejects.toThrow(/cannot be stale/);
  });

  it("renames arguments and fields for the agent and not in the log", async () => {
    const world = await open(SHOP, [
      {
        kind: "drift",
        tool: "check_stock",
        args: { sku: "article" },
        result: { free: "available" },
      },
    ]);
    const tool = world.tools.find(({ spec }) => spec.name === "check_stock");
    expect(tool?.spec.inputSchema.required).toEqual(["article"]);
    const result = await use(world, "check_stock", { article: "MUG-1" });
    expect(result.json()).toEqual({ sku: "MUG-1", available: 3 });
    expect(world.calls[0]?.args).toEqual({ sku: "MUG-1" });
  });

  it("reorders a list and loses nothing of it", async () => {
    const spec = { ...SHOP, others: 4 };
    const list = async (faults: FaultSpec[]) => {
      const world = await open(spec, faults, 3);
      const found = await use(world, "search_customers", {
        query: "shop.test",
      });
      return select(JSON.parse(found.text), parsePath("items[*].id")).map(
        ({ value }) => String(value),
      );
    };
    const [plain, mixed] = [
      await list([]),
      await list([{ kind: "reordered", tool: "search_customers" }]),
    ];
    expect(mixed).not.toEqual(plain);
    expect([...mixed].sort()).toEqual([...plain].sort());
  });

  it("cuts a result off and says so, also in what is behind the text", async () => {
    const world = await open(SHOP, [
      { kind: "truncated", tool: "search_customers", chars: 10 },
    ]);
    const result = await use(world, "search_customers", { query: ADA });
    expect(result.text).toHaveLength(10 + "\n[cut off]".length);
    expect(result.data).toBeUndefined();
  });

  it("waits for a slow tool on the clock of the run", async () => {
    const own = new VirtualClock();
    const world = await openWorld(
      {
        world: businessSpecOf(SHOP),
        faults: [{ kind: "slow", tool: "check_stock", delayMs: 5000 }],
      },
      1,
      own,
    );
    let done = false;
    const call = use(world, "check_stock", { sku: "MUG-1" }).then(() => {
      done = true;
    });
    await own.advance(4999);
    expect(done).toBe(false);
    await own.advance(1);
    await call;
    expect(done).toBe(true);
  });

  it("refuses a fault for a tool the world does not have", async () => {
    await expect(
      open(SHOP, [{ kind: "reordered", tool: "nope" }]),
    ).rejects.toThrow(/does not have/);
  });
});
