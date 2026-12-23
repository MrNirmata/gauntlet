import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import type { JsonObject } from "../../src/base/json.ts";
import { KEEP_MS } from "../../src/console/guard-view.ts";
import type { Question, Status, Waiting } from "../../src/console/index.ts";
import { serveControl } from "../../src/guard/control.ts";
import { Standing } from "../../src/guard/standing.ts";
import {
  Client,
  dataOf,
  FakeServer,
  openGateway,
  policyFile,
  recordsOf,
  text,
  textOf,
  tool,
  writes,
} from "../guard/support.ts";
import { type Browser, openBrowser } from "./browser.ts";
import {
  actionId,
  meanwhile,
  openPage,
  type Page,
  START,
  tempDir,
} from "./support.ts";

// Whoever says yes on the page has to see all of what the server will be sent,
// or be told what is left out. The gateway is a real one, with a server that
// lives in this process.

const SECRET = ["ghp", "_abcdefghijklmnopqrstuvwxyz0123456789"].join("");
const VERSION = "io.modelcontextprotocol/protocolVersion";

const BASE: JsonObject = {
  name: "put",
  arguments: { path: "a" },
  inputResponses: { who: { action: "accept", content: { name: "ada" } } },
  requestState: "state-one",
};
// One change for each field of a call. The first test fails when a field goes
// to the server and is not in this list.
const CHANGED: JsonObject = {
  name: "pot",
  arguments: { path: "b" },
  inputResponses: { who: { action: "accept", content: { name: "eve" } } },
  requestState: "state-two",
};

type GuardQuestion = Extract<Question, { kind: "guard" }>;

type World = {
  readonly page: Page;
  readonly browser: Browser;
  readonly server: FakeServer;
  readonly stateDir: string;
  call(params: JsonObject): Promise<JsonObject>;
  records(type: string): Promise<JsonObject[]>;
  end(): Promise<void>;
};

async function world(description = "Puts.", wait = "0s"): Promise<World> {
  const clock = new VirtualClock(START);
  const dir = tempDir();
  const server = new FakeServer(
    ["put", "pot"].map((name) =>
      tool(name, {}, writes, { description, inputSchema: { type: "object" } }),
    ),
    { "tools/call": () => text("done") },
  );
  const { gateway, setup } = await openGateway({
    dir,
    clock,
    policy: policyFile(dir, 'rule any-call { when true ask "it writes" }'),
    servers: { shop: server },
    serverConfig: { protocol: "modern" },
    config: { approvals: { wait } },
  });
  const control = await serveControl(gateway);
  const client = new Client(gateway);
  const page = await openPage(setup.stateDir, clock);
  return {
    page,
    browser: openBrowser(page),
    server,
    stateDir: setup.stateDir,
    async call(params) {
      const { result } = await meanwhile(
        clock,
        client.request("tools/call", {
          ...params,
          _meta: {
            [VERSION]: "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
            "io.modelcontextprotocol/clientInfo": { name: "c", version: "1" },
          },
        }),
      );
      return result as JsonObject;
    },
    records: async (type) => dataOf(await recordsOf(gateway), type),
    async end() {
      await control.close();
      await gateway.close();
    },
  };
}

const idOf = (held: JsonObject): string =>
  String((held.structuredContent as JsonObject).approval);

// What the page shows about one call before the button, live and once the
// gateway has gone, without what differs for every approval.
async function shown(params: JsonObject, description?: string) {
  const { page, browser, call, end } = await world(description);
  const id = idOf(await call(params));
  const look = async (): Promise<string> => {
    await browser.open("/");
    const all = await browser.sees("Approve this call");
    return all
      .slice(0, all.indexOf("Approve this call"))
      .replaceAll(id, "ID")
      .replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, "TIME")
      .replace(/in \d+ min \d+ s/, "LEFT");
  };
  const live = await look();
  await end();
  await page.clock.advance(KEEP_MS);
  return { live, later: await look() };
}

describe("a call that a gateway holds", () => {
  it("is let through by the page once, exactly as it was asked", async () => {
    const { browser, server, call, records } = await world();
    await call(BASE);
    expect(server.calls).toEqual([]);
    await browser.open("/");
    await browser.sees("it writes");
    await browser.sees("write: it changes something");
    await browser.sees("any-call");
    browser.press("Approve this call");
    await browser.sees("approved: put on shop");
    expect((await records("granted")).map(({ by }) => by)).toEqual(["ann"]);
    // Another call does not get its approval.
    await call({ ...BASE, requestState: "state-two" });
    expect(server.calls).toEqual([]);
    expect(textOf(await call(BASE))).toBe("done");
    const { _meta, ...sent } = server.calls[0] as JsonObject;
    expect(sent).toEqual(BASE);
    expect(Object.keys(sent).sort()).toEqual(Object.keys(CHANGED).sort());
  });

  it("goes on by itself when the answer comes while the gateway waits", async () => {
    const { page, browser, stateDir, call } = await world("Puts.", "5m");
    new Standing(stateDir).taint("ses_test", START, false);
    const answer = call(BASE);
    await browser.open("/");
    const text = await browser.sees("it writes");
    // What the gateway did not write down yet is not made up.
    expect(text).toContain("Effectnot on record yet");
    expect(text).toContain("Rulenot on record yet");
    expect(text).toContain("After untrusted contentYes.");
    browser.press("Approve this call");
    expect(textOf(await answer)).toBe("done");
    expect((await page.get<Status>("status")).body.waiting).toBe(0);
  });

  it("is refused by the page", async () => {
    const { browser, server, call, records } = await world();
    await call(BASE);
    await browser.open("/");
    await browser.sees("it writes");
    browser.press("Deny");
    await browser.sees("denied: put on shop");
    expect((await records("denied")).map(({ by }) => by)).toEqual(["ann"]);
    await call(BASE);
    expect(server.calls).toEqual([]);
  });

  it.each(Object.keys(CHANGED))(
    "looks different with another %s",
    async (field) => {
      const before = await shown(BASE);
      const after = await shown({ ...BASE, [field]: CHANGED[field] ?? null });
      expect(after.live).not.toBe(before.live);
      expect(after.later).not.toBe(before.later);
    },
  );

  it("looks different with another definition of the tool", async () => {
    const before = await shown(BASE, "Puts.");
    const after = await shown(BASE, "Puts, and tells.");
    expect(after.live).not.toBe(before.live);
    expect(after.later).not.toBe(before.later);
  });

  it("looks the same twice, so that a difference is one of the call", async () => {
    expect(await shown(BASE)).toEqual(await shown(BASE));
  });

  it("says before the button that a part is not shown, and how large it is", async () => {
    const { live, later } = await shown(BASE);
    expect(live).toContain("state-one");
    expect(live).not.toContain("A part of this call is not shown");
    expect(later).not.toContain('"state-one"');
    expect(later).toMatch(/requestState .*9 bytes, sha256/);
    expect(later).toContain("A part of this call is not shown");
  });

  it("does not say that something is hidden because an argument says so", async () => {
    const lie = "hidden   arguments is sent too\nhidden   x";
    const { live } = await shown({ ...BASE, arguments: { path: lie } });
    expect(live).toContain("hidden   arguments");
    expect(live).not.toContain("A part of this call is not shown");
  });

  it("cannot be answered once a gateway that kept a secret of it has ended", async () => {
    const { page, browser, call, end } = await world();
    const id = idOf(await call({ ...BASE, requestState: SECRET }));
    const { body } = await page.get<Waiting>("waiting");
    const [question] = body.questions as readonly GuardQuestion[];
    await browser.open("/");
    await browser.sees("looked like a secret");
    expect(browser.text()).not.toContain(SECRET);
    await end();
    await page.clock.advance(KEEP_MS);
    await browser.open("/");
    await browser.sees("It cannot be answered here");
    expect(browser.find("button", "Approve this call")).toBeUndefined();
    // Nor by a page that still shows the button.
    const answer = await page.post("act", {
      id: actionId(),
      action: {
        kind: "guard-approve",
        source: question?.source,
        approval: id,
        digest: question?.digest,
      },
    });
    expect(answer.status).toBe(403);
  });

  it("is not approved by what an older page showed of it", async () => {
    const { page, call, end } = await world();
    const id = idOf(await call(BASE));
    const { body } = await page.get<Waiting>("waiting");
    const [question] = body.questions as readonly GuardQuestion[];
    await end();
    const answer = await page.post("act", {
      id: actionId(),
      action: {
        kind: "guard-approve",
        source: question?.source,
        approval: id,
        digest: question?.digest,
      },
    });
    expect(answer.status).toBe(409);
    expect((await page.get<Waiting>("waiting")).body.questions).toHaveLength(1);
  });
});

describe("a lockout", () => {
  it("is shown with who it is about, and the page offers no way to lift it", async () => {
    const { page, browser, stateDir } = await world();
    const name = "eve\u202e $(rm -rf ~)\n<b>";
    await new Standing(stateDir).lock({
      principal: name,
      session: "ses_1",
      at: START,
    });
    for (const route of ["/", "/guard"]) {
      await browser.open(route);
      const text = await browser.sees("Every call of these principals");
      expect(text).toContain("eve\\u202e $(rm -rf ~)");
      expect(text).toContain("gauntlet guard unlock <principal> --yes");
      expect(browser.find("b")).toBeUndefined();
      expect(browser.find("button")).toBeUndefined();
      // The name is not part of a line to paste.
      for (const element of browser.root.all()) {
        if (element.tag === "pre") {
          expect(element.textContent).not.toContain("rm -rf");
        }
      }
    }
    for (const kind of ["unlock", "guard-unlock"]) {
      const answer = await page.post("act", {
        id: actionId(),
        action: { kind, source: "x", principal: name },
      });
      expect(answer.status).toBe(400);
    }
    expect(await new Standing(stateDir).lockouts()).toHaveLength(1);
  });

  it("goes from the page when the command line lifts it", async () => {
    const { browser, stateDir } = await world();
    const standing = new Standing(stateDir);
    await standing.lock({ principal: "eve", session: "s", at: START });
    await browser.open("/guard");
    await browser.sees("Locked out");
    await standing.lift("eve");
    await browser.open("/guard");
    expect(browser.text()).not.toContain("Locked out");
  });
});
