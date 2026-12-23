import { type Decoder, tryDecode } from "../base/decode.ts";
import { GauntletError } from "../base/errors.ts";
import { isRecord, type Json, type JsonObject } from "../base/json.ts";
import type { JournalRecord } from "../journal/types.ts";

// A record is written once and read for as long as the journal is kept. Each
// one carries the version of the schema it was written under, and a reader
// brings it to its own version one step at a time.
export type RawEvent = { readonly type: string; readonly data: JsonObject };

// Takes an event of one version to the next.
export type Upgrade = (event: RawEvent) => RawEvent;

export type Decoders = Readonly<Record<string, Decoder<unknown>>>;

type DataOf<D> = D extends Decoder<infer T> ? T : never;
export type EventOf<T extends Decoders> = {
  readonly [K in keyof T & string]: {
    readonly type: K;
    readonly data: DataOf<T[K]>;
  };
}[keyof T & string];

export type Codec<E> = {
  encode(event: E): { readonly type: string; readonly data: Json };
  // Throws "corrupt" for a record this version cannot read. An event that is
  // passed over would leave a state that no writer ever had.
  decode(record: Pick<JournalRecord, "seq" | "type" | "data">): E;
};

export function eventCodec<const T extends Decoders>(
  decoders: T,
  // upgrades[0] takes version 1 to version 2. The version written is one more
  // than there are upgrades.
  upgrades: readonly Upgrade[] = [],
): Codec<EventOf<T>> {
  const current = upgrades.length + 1;
  return {
    encode({ type, data }) {
      return { type, data: { ...(data as JsonObject), v: current } };
    },
    decode({ seq, type, data }) {
      const fail = (why: string): never => {
        throw new GauntletError("corrupt", `record ${seq}, ${type}: ${why}`, {
          details: { seq },
        });
      };
      if (!isRecord(data)) return fail("the data is not an object");
      const { v, ...rest } = data;
      if (!Number.isSafeInteger(v) || (v as number) < 1) {
        return fail("it has no schema version");
      }
      if ((v as number) > current) {
        return fail(
          `it has schema version ${v}, and this version reads up to ${current}`,
        );
      }
      let event: RawEvent = { type, data: rest as JsonObject };
      for (const upgrade of upgrades.slice((v as number) - 1)) {
        event = upgrade(event);
      }
      const decoder = Object.hasOwn(decoders, event.type)
        ? decoders[event.type]
        : undefined;
      if (!decoder) return fail("the type is not known");
      const result = tryDecode(decoder, event.data);
      if (!result.ok) {
        const [first] = result.problems;
        return fail(`${first?.path || "data"}: ${first?.message}`);
      }
      return { type: event.type, data: result.value } as EventOf<T>;
    },
  };
}
