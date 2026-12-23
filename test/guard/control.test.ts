import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { request } from "node:http";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { systemClock } from "../../src/base/clock.ts";
import { createLogger } from "../../src/base/log.ts";
import {
  decidePending,
  listPending,
  serveControl,
  statusOf,
} from "../../src/guard/control.ts";
import {
  Client,
  FakeServer,
  openGateway,
  tempDir,
  tool,
  writes,
} from "./support.ts";

const asker = {
  clock: systemClock,
  logger: createLogger({ write: () => {} }),
};

// The address of a socket has some hundred bytes, and the temp directory of
// macOS takes most of them. A longer one makes the gateway fall back to a
// port.
function shortDir(): string {
  const dir = mkdtempSync("/tmp/guard-");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Address = { token: string; socket?: string; port?: number };

function ask(
  { socket, port }: Address,
  headers: Record<string, string>,
): Promise<number> {
  const at = socket ? { socketPath: socket } : { host: "127.0.0.1", port };
  return new Promise((resolve, reject) => {
    request({ ...at, path: "/pending", headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    })
      .on("error", reject)
      .end();
  });
}

test.each([
  ["a socket", shortDir],
  ["a port", () => path.join(tempDir(), "x".repeat(100))],
])(
  "over %s, only who can read the token gets an answer",
  async (kind, place) => {
    const dir = place();
    const server = new FakeServer([tool("put", {}, writes)], {});
    const { gateway, setup } = await openGateway({
      dir,
      servers: { shop: server },
    });
    const control = await serveControl(gateway);
    const file = path.join(gateway.ledger.slot, "control.json");
    const address = JSON.parse(readFileSync(file, "utf8")) as Address;
    expect(address.socket === undefined).toBe(kind === "a port");
    for (const secret of [file, address.socket ?? file]) {
      expect(statSync(secret).mode & 0o777).toBe(0o600);
    }
    const authorization = `Bearer ${address.token}`;
    expect(await ask(address, {})).toBe(403);
    expect(await ask(address, { authorization: `${authorization}0` })).toBe(
      403,
    );
    expect(await ask(address, { authorization, origin: "http://a.test" })).toBe(
      403,
    );
    expect(await ask(address, { authorization })).toBe(200);

    const client = new Client(gateway);
    await client.start();
    await client.call("put");
    const [waiting] = await listPending(setup.stateDir, asker);
    if (!waiting) throw new Error("nothing waits");
    expect(waiting).toMatchObject({ tool: "put", running: true, exact: true });
    await decidePending(waiting, false, "me", asker);
    await expect(
      decidePending(waiting, true, "me", asker),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await listPending(setup.stateDir, asker)).toEqual([]);

    await control.close();
    expect(existsSync(file)).toBe(false);
    expect(await statusOf(gateway.ledger.slot)).toBeUndefined();
  },
);
