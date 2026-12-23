import type { VirtualClock } from "../../src/base/clock.ts";
import type { FetchLike } from "../../src/market/info.ts";

// Moves time until the promise settles, so that waits inside it pass.
export async function drive<T>(
  clock: VirtualClock,
  promise: Promise<T>,
  limitMs = 3_600_000,
): Promise<T> {
  let settled = false;
  const mark = (): void => {
    settled = true;
  };
  promise.then(mark, mark);
  const end = clock.now() + limitMs;
  while (!settled) {
    // Nobody waits for the clock, so it is the disk, and that takes real time.
    if (clock.pending === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      continue;
    }
    if (clock.now() >= end) throw new Error("nothing happened for an hour");
    await clock.advance(250);
  }
  return promise;
}

export type Asked = {
  readonly at: number;
  readonly body: Record<string, unknown> & { readonly type: string };
};

// An info endpoint with a log of what it was asked. The handler gives the
// value to answer with, or a whole response.
export function fakeInfo(
  clock: VirtualClock,
  handle: (body: Asked["body"], count: number) => unknown,
): { fetch: FetchLike; asked: Asked[] } {
  const asked: Asked[] = [];
  return {
    asked,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      asked.push({ at: clock.now(), body });
      const answer = handle(body, asked.length);
      if (answer instanceof Response) return answer;
      return Response.json(answer, {
        headers: { date: new Date(clock.now()).toUTCString() },
      });
    },
  };
}
