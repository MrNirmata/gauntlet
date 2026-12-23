import { symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { VirtualClock } from "../../src/base/clock.ts";
import { KEY_HEADER, SESSION_MS } from "../../src/console/access.ts";
import type {
  Failure,
  Page as Listed,
  SourceInfo,
} from "../../src/console/index.ts";
import { MAX_BODY, MAX_URL } from "../../src/console/server.ts";
import {
  journalAt,
  login,
  openPage,
  type Page,
  raw,
  records,
  reply,
  START,
  sourceId,
  tempDir,
} from "./support.ts";

async function page(options: Parameters<typeof openPage>[2] = {}) {
  const dir = tempDir();
  const clock = new VirtualClock(START);
  const journal = await journalAt(path.join(dir, "journal"), clock);
  await journal.append(records("notes", 3));
  return openPage(dir, clock, options);
}

// A request as a program sends it, with a Host header of its own choice.
const withHost = (
  { console, headers }: Page,
  host: string | undefined,
  target = "/api/status",
): Promise<number> =>
  new Promise((resolve, reject) => {
    const sent = httpRequest(
      {
        host: "127.0.0.1",
        port: console.port,
        path: target,
        setHost: false,
        headers: { ...headers, ...(host === undefined ? {} : { host }) },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    sent.on("error", reject);
    sent.end();
  });

describe("the name a request is addressed to", () => {
  it("is one of the console, or nothing is answered", async () => {
    const open = await page();
    const { port } = open.console;
    for (const good of [
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `LOCALHOST:${port}`,
      `[::1]:${port}`,
    ]) {
      expect(await withHost(open, good), good).toBe(200);
    }
    // A name of an attacker that resolves to this machine.
    for (const bad of [
      `evil.example:${port}`,
      `127.0.0.1.evil.example:${port}`,
      `localhost.evil.example:${port}`,
      `127.0.0.1:${port + 1}`,
      "127.0.0.1",
      `evil.example@127.0.0.1:${port}`,
      "",
    ]) {
      expect(await withHost(open, bad), bad).toBe(421);
      // The page itself is not handed out either.
      expect(await withHost(open, bad, "/"), bad).toBe(421);
    }
  });

  it("is given once", async () => {
    const { console } = await page();
    const { port } = console;
    const answer = await raw(
      port,
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`,
    );
    expect(answer).toMatch(/^HTTP\/1\.1 4(?:00|21) /);
    expect(answer).not.toMatch(/<!doctype/i);
  });

  it("can be one that was allowed at the start", async () => {
    const open = await page({ allowHosts: ["ops.example"] });
    const { port } = open.console;
    expect(await withHost(open, `ops.example:${port}`)).toBe(200);
    expect(await withHost(open, `other.example:${port}`)).toBe(421);
  });
});

describe("the page a request comes from", () => {
  it("is the console for a write, and a write that does not say so is refused", async () => {
    const open = await page();
    const source = await sourceId(open, "journal");
    const write = (headers: Record<string, string>) =>
      open.ask<Failure>("/api/verify", {
        method: "POST",
        headers: {
          ...open.headers,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ source }),
      });
    expect((await write({ origin: open.origin })).status).toBe(200);
    for (const headers of [
      {},
      { origin: "null" },
      { origin: "https://evil.example" },
      { origin: `https://127.0.0.1:${open.console.port}` },
      { origin: `http://127.0.0.1:${open.console.port + 1}` },
      { origin: `http://localhost:${open.console.port}` },
    ]) {
      const { status, body } = await write(headers);
      expect([status, body.code], JSON.stringify(headers)).toEqual([
        403,
        "origin",
      ]);
    }
  });

  it("is refused when the browser says that another site sent it, for a read too", async () => {
    const open = await page();
    for (const site of ["cross-site", "same-site", "none"]) {
      // fetch keeps this header for itself, so the bytes are written here.
      const { port } = open.console;
      const { cookie } = open.headers;
      const answer = await raw(
        port,
        `GET /api/status HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie}\r\n${KEY_HEADER}: ${open.headers[KEY_HEADER]}\r\nSec-Fetch-Site: ${site}\r\nConnection: close\r\n\r\n`,
      );
      expect(answer, site).toMatch(/^HTTP\/1\.1 403 /);
    }
  });

  it("gets no permission for another origin to read an answer", async () => {
    const open = await page();
    const { status, headers } = await open.ask("/api/status", {
      method: "OPTIONS",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": KEY_HEADER,
      },
    });
    expect(status).toBe(405);
    const names = [...headers.keys()];
    expect(names.filter((name) => name.startsWith("access-control"))).toEqual(
      [],
    );
  });

  it("does not take a body that a form of another site could send", async () => {
    const open = await page();
    for (const type of [
      "text/plain",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=x",
    ]) {
      const { status } = await open.ask("/api/verify", {
        method: "POST",
        headers: {
          ...open.headers,
          origin: open.origin,
          "content-type": type,
        },
        body: '{"source":"0000000000"}',
      });
      expect(status, type).toBe(400);
    }
  });
});

describe("signing in", () => {
  it("works once for a link", async () => {
    const open = await page();
    const again = await login(open.origin, open.token);
    expect(again.status).toBe(401);
    expect(again.headers.get("set-cookie")).toBeNull();
    // Somebody who tries it does not end the session that is there.
    expect((await open.get("status")).status).toBe(200);
  });

  it("does not work with a token that is wrong, and a wrong one does not use it up", async () => {
    const dir = tempDir();
    const { serveConsole } = await import("../../src/console/index.ts");
    const { silentLogger } = await import("../../src/base/log.ts");
    const console = await serveConsole({
      states: [dir],
      cwd: dir,
      by: "ann",
      clock: new VirtualClock(START),
      logger: silentLogger,
    });
    try {
      const token = console.link.split("=")[1] ?? "";
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      for (const wrong of [
        "",
        token.slice(0, -1),
        `${token}0`,
        token.toUpperCase() === token ? "" : token.toUpperCase(),
        "0".repeat(64),
      ]) {
        expect((await login(console.origin, wrong)).status).toBe(401);
      }
      expect((await login(console.origin, token)).status).toBe(200);
    } finally {
      await console.close();
    }
  });

  it("gives a cookie that no script and no other site can use", async () => {
    const dir = tempDir();
    const clock = new VirtualClock(START);
    const { serveConsole } = await import("../../src/console/index.ts");
    const { silentLogger } = await import("../../src/base/log.ts");
    const console = await serveConsole({
      states: [dir],
      cwd: dir,
      by: "ann",
      clock,
      logger: silentLogger,
    });
    try {
      const token = console.link.split("=")[1] ?? "";
      const { headers, body } = await login(console.origin, token);
      const cookie = headers.get("set-cookie") ?? "";
      expect(cookie.split("; ").slice(1).sort()).toEqual([
        "HttpOnly",
        "Max-Age=43200",
        "Path=/",
        "SameSite=Strict",
      ]);
      // Neither secret is the other one, or the token.
      const value = cookie.split(";")[0]?.split("=")[1] ?? "";
      expect(new Set([value, body.pageKey, token]).size).toBe(3);
    } finally {
      await console.close();
    }
  });

  it("is needed for every route, and takes both secrets", async () => {
    const open = await page();
    const { cookie = "", [KEY_HEADER]: key = "" } = open.headers;
    const wrong = "0".repeat(64);
    const lacking: Record<string, string>[] = [
      {},
      { cookie },
      { [KEY_HEADER]: key },
      { cookie, [KEY_HEADER]: wrong },
      { cookie: `${cookie.split("=")[0]}=${wrong}`, [KEY_HEADER]: key },
      { cookie: `other=1; x${cookie}`, [KEY_HEADER]: key },
      // The one in the place of the other.
      {
        cookie: `${cookie.split("=")[0]}=${key}`,
        [KEY_HEADER]: cookie.split("=")[1] ?? "",
      },
    ];
    const reads =
      "status waiting runs run guard evals eval desks desk orders order journals journal record feed nothing".split(
        " ",
      );
    for (const headers of lacking) {
      for (const route of reads) {
        const { status, body } = await open.ask<Failure>(`/api/${route}`, {
          headers,
        });
        expect([route, status, body.code]).toEqual([route, 401, "signed-out"]);
      }
      for (const route of ["act", "verify", "logout", "nothing"]) {
        const { status } = await open.ask(`/api/${route}`, {
          method: "POST",
          headers: {
            ...headers,
            origin: open.origin,
            "content-type": "application/json",
          },
          body: "{}",
        });
        expect([route, status]).toEqual([route, 401]);
      }
    }
    expect((await open.get("status")).status).toBe(200);
  });

  it("ends after its time and when a person signs out", async () => {
    const open = await page();
    open.clock.set(START + SESSION_MS - 1);
    expect((await open.get("status")).status).toBe(200);
    open.clock.set(START + SESSION_MS);
    expect((await open.get("status")).status).toBe(401);

    const other = await page();
    const out = await other.post("logout", {});
    expect(out.headers.get("set-cookie")).toMatch(/Max-Age=0$/);
    // The old cookie and key are of no use to whoever kept them.
    expect((await other.get("status")).status).toBe(401);
  });

  it("leaves no secret in the log or in any answer", async () => {
    const open = await page();
    await login(open.origin, open.token);
    await login(open.origin, "f".repeat(64));
    await open.get("status");
    await open.get<Listed<SourceInfo>>("journals");
    await open.ask("/nothing");
    const { cookie = "", [KEY_HEADER]: key = "" } = open.headers;
    const said = [
      open.log.join("\n"),
      (await open.get("status")).text,
      (await open.ask("/")).text,
    ].join("\n");
    expect(open.log.length).toBeGreaterThan(0);
    for (const secret of [open.token, key, cookie.split("=")[1] ?? "none"]) {
      expect(said).not.toContain(secret);
    }
  });
});

describe("an answer", () => {
  it("carries a policy that lets nothing inline, foreign, or framed run", async () => {
    const open = await page();
    for (const target of ["/", "/api/status", "/api/nothing", "/nothing"]) {
      const { headers } = await open.ask(target);
      const policy = headers.get("content-security-policy") ?? "";
      const rules = new Map(
        policy.split("; ").map((rule) => {
          const [name = "", ...values] = rule.split(" ");
          return [name, values.join(" ")];
        }),
      );
      expect(rules.get("default-src")).toBe("'none'");
      expect(rules.get("script-src")).toBe("'self'");
      expect(rules.get("style-src")).toBe("'self'");
      expect(rules.get("connect-src")).toBe("'self'");
      expect(rules.get("frame-ancestors")).toBe("'none'");
      expect(rules.get("form-action")).toBe("'none'");
      expect(rules.get("base-uri")).toBe("'none'");
      expect(policy).not.toMatch(/unsafe|https?:|\*|data:/);
      expect(headers.get("x-content-type-options")).toBe("nosniff");
      expect(headers.get("referrer-policy")).toBe("no-referrer");
      expect(headers.get("x-frame-options")).toBe("DENY");
      expect(headers.get("cache-control")).toBe("no-store");
      expect(headers.get("x-powered-by")).toBeNull();
    }
  });

  it("hands out a page that needs no exception from it", async () => {
    const open = await page();
    const { text, headers } = await open.ask("/");
    expect(headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(text).not.toMatch(/<style|\sstyle=|\son\w+=|https?:/);
    const scripts = text.match(/<script[^>]*>[^<]*/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) expect(script).toMatch(/src="\/[^"]+">$/);
    const linked = [...text.matchAll(/(?:src|href)="(\/[^"]+)"/g)];
    for (const [, target = ""] of linked) {
      expect((await open.ask(target)).status, target).toBe(200);
    }
  });

  it("serves every module that a module of the page asks for, and nothing from elsewhere", async () => {
    const open = await page();
    const { text } = await open.ask("/");
    const [, first = ""] = /<script[^>]*src="([^"]+)"/.exec(text) ?? [];
    const seen = new Set<string>();
    const queue = [first];
    for (const target of queue) {
      if (seen.has(target)) continue;
      seen.add(target);
      const { status, headers, text: code } = await open.ask(target);
      expect(status, target).toBe(200);
      expect(headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(code).not.toMatch(
        /innerHTML|outerHTML|insertAdjacent|document\.write|\beval\(|new Function|https?:\/\/(?!www\.w3\.org\/2000\/svg)/,
      );
      for (const [, next = ""] of code.matchAll(
        /(?:from|import)\s*"([^"]+)"/g,
      )) {
        expect(next).toMatch(/^\.\.?\//);
        queue.push(new URL(next, `http://x${target}`).pathname);
      }
    }
    expect(seen.size).toBeGreaterThan(12);
  });
});

describe("a path", () => {
  it("never reaches a file", async () => {
    const open = await page();
    writeFileSync(path.join(open.dir, "secret.txt"), "do not serve this");
    const { port } = open.console;
    for (const target of [
      "/../secret.txt",
      "/assets/../../../../../../etc/passwd",
      "/assets/console/page/../server.ts",
      "/assets/%2e%2e/%2e%2e/package.json",
      "/assets/..%2f..%2fpackage.json",
      "/assets/..\\..\\package.json",
      "/assets/console/server.ts",
      "/assets/console/page/app.ts%00.css",
      "//etc/passwd",
      `http://127.0.0.1:${port}/`,
      "/assets/__proto__",
      "/constructor",
      "/api/__proto__",
      "/api/constructor",
      "/secret.txt",
      "*",
    ]) {
      const { cookie } = open.headers;
      const answer = await raw(
        port,
        `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie}\r\n${KEY_HEADER}: ${open.headers[KEY_HEADER]}\r\nConnection: close\r\n\r\n`,
      );
      expect(answer, target).toMatch(/^HTTP\/1\.1 40[04] /);
      expect(answer).not.toMatch(/root:|devDependencies|do not serve|import /);
    }
  });

  it("does not name a journal outside the directories, or one behind a link", async () => {
    const elsewhere = tempDir();
    const clock = new VirtualClock(START);
    const other = await journalAt(path.join(elsewhere, "journal"), clock);
    await other.append(records("notes", 1));
    const dir = tempDir();
    await journalAt(path.join(dir, "journal"), clock);
    symlinkSync(elsewhere, path.join(dir, "link"));
    const open = await openPage(dir, clock);
    const { body } = await open.get<Listed<SourceInfo>>("journals");
    expect(body.rows.map((row) => row.dir)).toEqual(["journal"]);
    for (const source of [
      "../../etc",
      path.join(elsewhere, "journal"),
      "__proto__",
      "0000000000",
    ]) {
      const { status } = await open.get(
        `journal?source=${encodeURIComponent(source)}`,
      );
      expect(status, source).toBe(404);
    }
  });

  it("cannot put a header or a second answer into the reply", async () => {
    const open = await page();
    for (const evil of [
      "x%0d%0aSet-Cookie:%20a=b",
      "x%0d%0a%0d%0aHTTP/1.1%20200%20OK",
      "%E5%98%8D%E5%98%8ASet-Cookie:a=b",
    ]) {
      for (const target of [
        `/api/run?source=${evil}&id=${evil}`,
        `/api/nothing?${evil}=1`,
        `/runs?cursor=${evil}`,
      ]) {
        const { headers, text } = await open.ask(target);
        expect(headers.get("set-cookie"), target).toBeNull();
        expect(text).not.toMatch(/\r|\nSet-Cookie/i);
      }
    }
    const { port } = open.console;
    const split = await raw(
      port,
      `GET /x\r\nHost: 127.0.0.1:${port}\r\n\r\nGET / HTTP/1.1\r\n\r\n`,
    );
    // An old form of a request, and what comes after it is not a second one.
    expect(split).toMatch(/^HTTP\/1\.1 404 /);
    expect(split.match(/HTTP\/1\.1 \d/g)).toHaveLength(1);
  });
});

describe("a limit", () => {
  it("holds for the length of a URL and the number of parameters", async () => {
    const open = await page();
    const long = "a".repeat(MAX_URL);
    // The page reads its own address, so only the length is wrong with this.
    expect((await open.ask(`/runs?cursor=${long.slice(20)}`)).status).toBe(200);
    expect((await open.ask(`/runs?cursor=${long}`)).status).toBe(400);
    const many = Array.from({ length: 9 }, (_, index) => `p${index}=1`);
    expect((await open.ask(`/api/runs?${many.join("&")}`)).status).toBe(400);
    expect((await open.ask("/api/runs?cursor=a&cursor=b")).status).toBe(400);
    expect((await open.ask("/api/runs?what=1")).status).toBe(400);
  });

  it("holds for headers", async () => {
    const open = await page();
    const { status } = await open.ask("/", {
      headers: { "x-long": "a".repeat(20_000) },
    });
    expect(status).toBe(431);
  });

  it("holds for a body, whether it says how long it is or not", async () => {
    const open = await page();
    const { status, body } = await open.post<Failure>("verify", {
      source: "a".repeat(MAX_BODY),
    });
    expect([status, body.code]).toEqual([400, "invalid-argument"]);
    // In pieces, and with no end.
    const { port } = open.console;
    const { cookie } = open.headers;
    const piece = `2000\r\n${"a".repeat(0x2000)}\r\n`;
    const answer = await raw(
      port,
      `POST /api/act HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${open.origin}\r\nCookie: ${cookie}\r\n${KEY_HEADER}: ${open.headers[KEY_HEADER]}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${piece.repeat(9)}`,
    );
    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    expect((await open.get("status")).status).toBe(200);
  });

  // One limit at a time, with the others far away, so that none stands in for
  // another. raw() gives up after 5 s.
  const FAR = 60_000;

  it("holds for a client that never ends its headers", async () => {
    const open = await page({
      timeouts: { headersMs: 100, requestMs: FAR, idleMs: FAR },
    });
    const answer = await raw(
      open.console.port,
      "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX: ",
    );
    expect(answer).toMatch(/^HTTP\/1\.1 408 /);
    expect((await open.get("status")).status).toBe(200);
  });

  it("holds for a client that never ends its body", async () => {
    const open = await page({
      timeouts: { headersMs: 100, requestMs: 200, idleMs: FAR },
    });
    const { port } = open.console;
    const { cookie } = open.headers;
    const answer = await raw(
      port,
      `POST /api/act HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${open.origin}\r\nCookie: ${cookie}\r\n${KEY_HEADER}: ${open.headers[KEY_HEADER]}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{`,
    );
    expect(answer).toMatch(/^HTTP\/1\.1 4\d\d /);
    expect((await open.get("status")).status).toBe(200);
  });

  it("holds for a connection on which nothing moves", async () => {
    const open = await page({
      timeouts: { headersMs: FAR, requestMs: FAR, idleMs: 100 },
    });
    expect(await raw(open.console.port, "GET / HTTP/1.1\r\n")).toBe("");
    expect((await open.get("status")).status).toBe(200);
  });

  it("holds for the number of connections", async () => {
    const open = await page();
    const sockets = Array.from({ length: 80 }, () =>
      connect(open.console.port, "127.0.0.1"),
    );
    try {
      const closed = await Promise.all(
        sockets.map(
          (socket) =>
            new Promise<boolean>((resolve) => {
              socket.on("error", () => resolve(true));
              socket.on("close", () => resolve(true));
              socket.on("connect", () => setTimeout(() => resolve(false), 50));
            }),
        ),
      );
      expect(closed.filter((isClosed) => !isClosed).length).toBeLessThan(65);
      expect(closed.filter(Boolean).length).toBeGreaterThan(10);
    } finally {
      for (const socket of sockets) socket.destroy();
    }
  });
});

describe("JSON", () => {
  it("with keys of a prototype changes no object", async () => {
    const open = await page();
    const { origin } = open;
    const headers = {
      ...open.headers,
      origin,
      "content-type": "application/json",
    };
    for (const body of [
      '{"__proto__":{"source":"x"}}',
      '{"constructor":{"prototype":{"polluted":1}},"source":"x"}',
      '{"id":"aaaaaaaaaaaaaaaaaaaa","action":{"__proto__":{"kind":"kill"}}}',
      '{"source":"0000000000","__proto__":{"polluted":1}}',
      "[]",
      "null",
      "",
      "{",
      '{"source":"0000000000","source":"0000000001"}',
      `${"[".repeat(5000)}${"]".repeat(5000)}`,
    ]) {
      for (const route of ["act", "verify", "login"]) {
        const answer = await reply(
          await fetch(`${origin}/api/${route}`, {
            method: "POST",
            headers,
            body,
          }),
        );
        expect([400, 404], `${route} ${body.slice(0, 60)}`).toContain(
          answer.status,
        );
      }
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((await open.get("status")).status).toBe(200);
  });
});
