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
  const trips = new Map<string, number>();
  const lifted = new Map<string, number>();
  const all = readState(stateDir, { ...reading, whole: true });
  for await (const record of all) {
    const { stream, type, data, ts } = record;
    if (!stream.startsWith("guard:")) continue;
    const fields = data as JsonObject;
    const session = stream.slice("guard:".length);
    if (
      (type === "outcome" && fields.untrusted === true) ||
      (type === "call" && fields.tainted === true)
    ) {
      if (!CONNECTION.test(session)) tainted.add(session);
    }
    if (type === "tripped") trips.set(keyOf(record), ts);
    if (type === "lifted") {
      const principal = String(fields.principal);
      lifted.set(principal, Math.max(ts, lifted.get(principal) ?? ts));
    }
  }
  const locked: Lockout[] = [];
  if (trips.size === 0) return { tainted, locked };
  // Whose sessions they were. Read apart, so that not every session there
  // ever was is held in memory.
  for await (const record of readState(stateDir, {
    ...reading,
    types: ["session"],
  })) {
    const at = trips.get(keyOf(record));
    if (at === undefined) continue;
    trips.delete(keyOf(record));
    const { principal: name, mode } = record.data as JsonObject;
    const principal = String(name);
    if (mode === "observe" || at < (lifted.get(principal) ?? 0)) continue;
    const session = record.stream.slice("guard:".length);
    locked.push({ principal, session, at });
  }
  const [nameless] = trips.keys();
  if (nameless === undefined) return { tainted, locked };
  throw new GauntletError(
    "corrupt",
    `the journal says that a planted secret was sent, and not for whom: ${nameless}`,
  );
}

// The same session can have parts in several slots.
function keyOf(record: JournalRecord & { readonly slot: string }): string {
  return `${record.slot} ${record.stream}`;
}
