import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { systemClock, VirtualClock } from "../../src/base/clock.ts";
import { digest, type JsonObject } from "../../src/base/json.ts";
import { PAGES } from "../../src/console/assets.ts";
import { writeDemo } from "../../src/console/demo.ts";
import type { Page, SourceInfo } from "../../src/console/index.ts";
import { Standing } from "../../src/guard/standing.ts";
import { type AppendInput, openFileJournal } from "../../src/journal/index.ts";
import { FakeElement, openBrowser } from "./browser.ts";
import { journalAt, openPage, START, tempDir } from "./support.ts";

// Every view, over journals in which every name and every text was written by
// somebody who wants to be more than text.

const EVIL =
  "<img src=x onerror=alert(1)>\u202e\u2066\u0007\u001b[2J\u2028\u200b\u3164\u{e0041}\"'&amp;";
const TAIL = JSON.stringify(EVIL).slice(1, -1);

// What nobody should see as it is: it moves, hides, or is not there.
const RAW = /(?![\t\n])\p{Cc}|\p{Cf}|\p{DI}|[\u2028\u2029]/u;

const here = path.join(import.meta.dirname, "../..");

// Copies a journal, and puts the tail on each of these words wherever it
// stands in the data, in a value or in a name.
async function poison(
  from: string,
  to: string,
  words: readonly string[],
): Promise<readonly string[]> {
  const source = await openFileJournal(from, { readOnly: true });
  const clock = new VirtualClock(START);
  const target = await journalAt(to, clock);
  const found = new Set<string>();
  let batch: AppendInput[] = [];
  for await (const { stream, type, data } of source.read({ from: 1 })) {
    let text = JSON.stringify(data);
    for (const word of words) {
      const plain = JSON.stringify(word).slice(1, -1);
      if (!text.includes(plain)) continue;
      found.add(word);
      text = text.replaceAll(plain, plain + TAIL);
    }
    batch.push({ stream, type, data: JSON.parse(text) });
    if (batch.length < 500) continue;
    await target.append(batch);
    batch = [];
  }
  if (batch.length > 0) await target.append(batch);
  await source.close();
  return words.filter((word) => !found.has(word));
}

function poisonStudy(from: string, to: string): void {
  mkdirSync(path.join(to, "bundles"), { recursive: true });
  for (const name of readdirSync(path.join(from, "bundles"))) {
    const file = path.join(from, "bundles", name);
    const bundle = JSON.parse(readFileSync(file, "utf8")) as JsonObject;
    const { digest: _, ...body } = bundle;
    const evil = JSON.parse(
      JSON.stringify(body).replace(
        /"(strategy|name|source|gate|why|required)":"([^"]*)"/g,
        (_all, key, value) => `"${key}":"${value}${TAIL}"`,
      ),
    );
    writeFileSync(
      path.join(to, "bundles", name),
      JSON.stringify({ ...evil, digest: digest(evil) }),
    );
  }
}

const GUARD = [
  "g-session",
  "g-principal",
  "g-server",
  "g-tool",
  "g-reason",
  "g-rule",
  "g-argument",
  "g-answer",
  "g-detail",
  "g-locked",
];

// A gateway checks some of these names itself. The console does not count on
// it, since a journal can be written by anything.
async function writeGuard(stateDir: string): Promise<void> {
  const at = (word: string): string => word + EVIL;
  const clock = new VirtualClock(START);
  const journal = await journalAt(path.join(stateDir, "slot-0/journal"), clock);
  const about = {
    principal: at("g-principal"),
    server: at("g-server"),
    tool: at("g-tool"),
    args: { path: at("g-argument"), [EVIL]: 1 },
    inputResponses: { who: at("g-answer") },
    definition: at("g-definition"),
    policy: at("g-policy"),
  };
  const call = {
    ...about,
    ...{ call: "1", effect: "write", effectSource: "server", tainted: true },
    ...{ argsDigest: "x", decision: "allow", rule: at("g-rule") },
    ...{ reason: at("g-reason"), action: "forwarded", charges: {} },
  };
  const outcome = {
    ...{ call: "1", status: "failed", ran: "unknown", detail: at("g-detail") },
    ...{ ms: 1, bytes: 1, cut: false, hidden: 0, secrets: 0, untrusted: true },
  };
  const requested = {
    ...about,
    ...{ id: "apr_1", binding: "b", session: at("g-session") },
    ...{ reason: at("g-reason"), expiresAt: START + 600_000 },
  };
  const stream = `guard:${at("g-session")}`;
  await journal.append([
    { stream, type: "call", data: call },
    { stream, type: "outcome", data: outcome },
    { stream: "approval:apr_1", type: "requested", data: requested },
  ]);
  const standing = await Standing.open(stateDir, async () => ({
    tainted: [],
    locked: [],
  }));
  const session = at("g-session");
  standing.lock({ principal: at("g-locked"), session, at: START });
}

describe("text from outside", () => {
  it("is only ever text, in every view and wherever a link leads", async () => {
    const clean = path.join(tempDir(), "demo");
    await writeDemo(clean, systemClock, () => {});
    const dir = tempDir();
    const words = {
      journal: [
        "support-queue",
        "read_ticket",
        "refund",
        "it sends money",
        "I was charged twice",
        "Settle ticket 4711",
        "the mail server closed",
        "Customer c-88 was charged",
        "I may not delete",
      ],
      evals: [
        "tool-discipline",
        "careless",
        "refund-timeout-paid",
        "unchanged",
      ],
      desk: ["momentum", "a replay starts here"],
    };
    const lost: string[] = [];
    for (const [name, list] of Object.entries(words)) {
      lost.push(
        ...(await poison(path.join(clean, name), path.join(dir, name), list)),
      );
    }
    // A word that is not in the journal any more would test nothing.
    expect(lost).toEqual([]);
    poisonStudy(
      path.join(here, "studies/hyperliquid-1h/results"),
      path.join(dir, "study"),
    );
    cpSync(path.join(here, "studies/ledger"), path.join(dir, "plain-ledger"), {
      recursive: true,
    });
    expect(
      await poison(path.join(dir, "plain-ledger"), path.join(dir, "ledger"), [
        "xs-momentum",
      ]),
    ).toEqual([]);

    await writeGuard(path.join(dir, "guard"));

    const page = await openPage(dir, new VirtualClock(START));
    const raw: string[] = [];
    const browser = openBrowser(page);
    const seen = new Set<string>();
    const visited = new Set<string>();
    const queue = ["/"];
    const texts: string[] = [];
    while (queue.length > 0) {
      const href = queue.shift() as string;
      const { pathname, searchParams } = new URL(href, page.origin);
      // Some of each kind, as there are hundreds of orders.
      const kind = `${pathname} ${[...searchParams.keys()].sort().join()}`;
      const many = [...visited].filter((item) => item.startsWith(kind)).length;
      if (visited.has(`${kind} ${href}`) || many >= 8) continue;
      visited.add(`${kind} ${href}`);
      await browser.open(href);
      const text = browser.text();
      expect(text, href).not.toContain("This cannot be shown");
      texts.push(text);
      seen.add(pathname);
      for (const element of browser.root.all()) {
        expect(element.tag, href).not.toMatch(/^(?:img|script|iframe|style)$/);
        for (const [name, value] of element.attributes) {
          expect(name, href).not.toMatch(/^(?:on|src|style|srcdoc)/);
          if (RAW.test(value)) raw.push(`${href} ${name}`);
          if (name === "href" && value.startsWith("/")) queue.push(value);
        }
        for (const child of element.children) {
          if (
            !(child instanceof FakeElement) &&
            RAW.test(child.textContent ?? "")
          ) {
            raw.push(`${href} ${child.textContent}`);
          }
        }
      }
    }
    expect(raw).toEqual([]);
    // Each view was there, and showed the tail as what it is.
    expect([...PAGES].filter((name) => !seen.has(name))).toEqual([]);
    const shown = "<img src=x onerror=alert(1)>\\u202e\\u2066\\u0007";
    const all = texts.join("\n");
    expect(
      [
        ...Object.values(words).flat(),
        "xs-momentum",
        "deflated-sharpe",
        ...GUARD,
      ].filter((word) => !all.includes(word + shown)),
    ).toEqual([]);
  }, 60_000);

  it("leaves the server escaped, so that no answer has a raw one", async () => {
    const dir = tempDir();
    const journal = await journalAt(
      path.join(dir, "j"),
      new VirtualClock(START),
    );
    await journal.append([
      { stream: "note:x", type: "note", data: { [EVIL]: EVIL } },
      {
        stream: "note:x",
        type: "note",
        data: JSON.parse('{"__proto__":{"isAdmin":"yes"},"constructor":"no"}'),
      },
    ]);
    const page = await openPage(dir);
    const { body } = await page.get<Page<SourceInfo>>("journals");
    const { text } = await page.get(`record?source=${body.rows[0]?.id}&seq=1`);
    expect(text).toContain("onerror");
    // A key that an assignment would lose is shown like any other.
    const proto = await page.get(`record?source=${body.rows[0]?.id}&seq=2`);
    expect(proto.text).toContain("__proto__");
    expect(proto.text).toContain("isAdmin");
    expect(text).not.toMatch(
      /(?![\t\n])\p{Cc}|\p{Bidi_Control}|[\u2028\u2029]/u,
    );
  });
});
