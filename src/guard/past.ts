import type { Clock } from "../base/clock.ts";
import { GauntletError } from "../base/errors.ts";
import type { JsonObject } from "../base/json.ts";
import type { Logger } from "../base/log.ts";
import type { JournalRecord } from "../journal/index.ts";
import type { Policy } from "../policy/index.ts";
import { chargesOf, type Ledger, readState } from "./ledger.ts";
import { DAY, dayOf, LimitBook } from "./limits.ts";
import { CONNECTION } from "./session.ts";
import type { Earlier, Lockout } from "./standing.ts";

// What a gateway that starts takes from the journal.

type Reading = { readonly clock: Clock; readonly logger: Logger };

// The calls that still count. How far back that is depends on the policy: the
// longest window, or the day for a budget. Nothing older is read.
export async function chargedBefore(
  ledger: Ledger,
  policy: Policy,
  {
    stateDir,
    alone,
    clock,
    logger,
  }: Reading & { readonly stateDir: string; readonly alone: boolean },
): Promise<LimitBook> {
  const book = new LimitBook(clock);
  const { rules } = policy.compiled;
  const now = clock.now();
  const starts = rules.flatMap((rule) => [
    ...rule.fixed.flatMap((item) =>
      item.kind === "limit" ? [now - item.limit.windowMs] : [],
    ),
    ...(rule.budgets.length > 0 ? [dayOf(now) * DAY] : []),
  ]);
  if (starts.length === 0) return book;
  const since = Math.min(...starts);
  const open = new Map<
    string,
    { readonly charges: ReturnType<typeof chargesOf>; readonly at: number }
  >();
  const take = (record: JournalRecord): void => {
    if (!record.stream.startsWith("guard:")) return;
    const data = record.data as JsonObject;
    const call = String(data.call);
    if (record.type === "call" && data.action === "forwarded") {
      const charges = chargesOf(record);
      book.restore(charges, record.ts);
      open.set(call, { charges, at: record.ts });
    }
    if (record.type !== "outcome") return;
    const charged = open.get(call);
    if (charged && data.ran === "no") book.refund(charged.charges, charged.at);
    open.delete(call);
  };
  for await (const record of ledger.read(await ledger.since(since))) {
    take(record);
  }
  if (alone) {
    const others = readState(stateDir, { clock, logger, since });
    for await (const record of others) {
      if (record.slot !== ledger.slot) take(record);
    }
  }
  return book;
}

// Everything the journals of all slots say about taint and lockouts. For a
// state directory that has no index of it yet, and then never again.
export async function standingBefore(
  stateDir: string,
  reading: Reading,
): Promise<Earlier> {
  const tainted = new Set<string>();
  const trips = new Map<string, Lockout>();
  const lifted = new Map<string, number>();
  const all = readState(stateDir, { ...reading, whole: true });
  for await (const { stream, type, data, ts } of all) {
    if (!stream.startsWith("guard:")) continue;
    const fields = data as JsonObject;
    const session = stream.slice("guard:".length);
    if (
      (type === "outcome" && fields.untrusted === true) ||
      (type === "call" && fields.tainted === true)
    ) {
      if (!CONNECTION.test(session)) tainted.add(session);
    }
    if (type !== "tripped" && type !== "lifted") continue;
    const { principal, mode } = fields;
    if (typeof principal !== "string") {
      throw new GauntletError(
        "corrupt",
        `the journal says that somebody was locked out or let go on, and not who: ${stream}`,
      );
    }
    // The last of each. The slots are read one after the other.
    if (type === "lifted") {
      lifted.set(principal, Math.max(ts, lifted.get(principal) ?? ts));
    } else if (mode !== "observe") {
      const before = trips.get(principal);
      if (!before || before.at < ts) {
        trips.set(principal, { principal, session, at: ts });
      }
    }
  }
  const locked = [...trips.values()].filter(
    ({ principal, at }) => at >= (lifted.get(principal) ?? at),
  );
  return { tainted, locked };
}
