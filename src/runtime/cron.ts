import { GauntletError } from "../base/errors.ts";

// A schedule in the five fields of cron, in UTC. No time zone, so no hour is
// there twice or not at all.
export type Cron = {
  readonly text: string;
  // The first time after `time`, at the start of a minute.
  next(time: number): number;
};

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// From one 29 February to the next can be eight years.
const SEARCHED_DAYS = 366 * 9;
const MAX_LENGTH = 200;

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of the month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  // 7 is Sunday as well.
  { name: "day of the week", min: 0, max: 7 },
] as const;

function refuse(why: string): GauntletError {
  return new GauntletError("invalid-config", `the schedule ${why}`);
}

export function parseCron(text: string): Cron {
  const parts = text.trim().split(/\s+/);
  if (text.length > MAX_LENGTH || parts.length !== FIELDS.length) {
    throw refuse(
      "has five fields: minute, hour, day of the month, month, day of the week",
    );
  }
  const [minutes, hours, days, months, weekdays] = parts.map(readField) as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ];
  if (weekdays.has(7)) weekdays.add(0);
  // As cron has it: when both fields are given, a day that fits one is enough.
  const either = !parts[2]?.startsWith("*") && !parts[4]?.startsWith("*");
  const fits = (day: Date): boolean => {
    if (!months.has(day.getUTCMonth() + 1)) return false;
    const inMonth = days.has(day.getUTCDate());
    const inWeek = weekdays.has(day.getUTCDay());
    return either ? inMonth || inWeek : inMonth && inWeek;
  };
  const find = (time: number): number | undefined => {
    const first = (Math.floor(time / MINUTE) + 1) * MINUTE;
    const today = Math.floor(first / DAY) * DAY;
    for (let count = 0; count < SEARCHED_DAYS; count += 1) {
      const day = today + count * DAY;
      if (!fits(new Date(day))) continue;
      for (let hour = 0; hour < 24; hour += 1) {
        if (!hours.has(hour)) continue;
        for (let minute = 0; minute < 60; minute += 1) {
          const at = day + (hour * 60 + minute) * MINUTE;
          if (minutes.has(minute) && at >= first) return at;
        }
      }
    }
    return undefined;
  };
  if (find(0) === undefined) throw refuse("names a day that never comes");
  return { text, next: (time) => find(time) as number };
}

function readField(text: string, index: number): Set<number> {
  const { name, min, max } = FIELDS[index] as (typeof FIELDS)[number];
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(
      part,
    );
    const [, from, to, every] = match ?? [];
    const step = Number(every ?? 1);
    const first = Number(from ?? min);
    // 5/10 is from 5 on, every 10.
    const last = Number(to ?? (from === undefined || every ? max : from));
    if (!match || step < 1 || first < min || last > max || first > last) {
      throw refuse(`has a ${name} from ${min} to ${max}`);
    }
    for (let value = first; value <= last; value += step) values.add(value);
  }
  return values;
}
