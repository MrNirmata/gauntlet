import { isIPv4, isIPv6 } from "node:net";

// The formats that are checked when a caller asks for it. The specification
// makes a format a remark, so an unknown one is not an error. None of these
// expressions has two ways to read the same text.
export const FORMATS: ReadonlyMap<string, (text: string) => boolean> = new Map([
  ["date-time", isDateTime],
  ["date", isDate],
  ["uri", isUri],
  ["email", isEmail],
  [
    "uuid",
    (text) =>
      /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(text),
  ],
  ["ipv4", isIPv4],
  // Node also takes a zone, as in fe80::1%eth0, which RFC 4291 does not have.
  ["ipv6", (text) => isIPv6(text) && !text.includes("%")],
]);

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isDate(text: string): boolean {
  const match = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number) as [
    number,
    number,
    number,
  ];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 && leap ? 29 : MONTH_DAYS[month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

function isDateTime(text: string): boolean {
  if (!/^.{10}t/i.test(text) || !isDate(text.slice(0, 10))) return false;
  const match =
    /^(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:z|([+-])(\d\d):(\d\d))$/i.exec(
      text.slice(11),
    );
  if (!match) return false;
  const [hour, minute, second] = match.slice(1, 4).map(Number) as [
    number,
    number,
    number,
  ];
  const offHour = Number(match[5] ?? 0);
  const offMinute = Number(match[6] ?? 0);
  if (hour > 23 || minute > 59 || offHour > 23 || offMinute > 59) return false;
  if (second < 60) return true;
  // A leap second comes at the end of a day in UTC.
  const offset = (offHour * 60 + offMinute) * (match[4] === "-" ? -1 : 1);
  const utc = (hour * 60 + minute - offset + 2880) % 1440;
  return second === 60 && utc === 1439;
}

// The dot-atom form of RFC 5321. A quoted local part and an address literal in
// place of the domain are valid there and refused here.
function isEmail(text: string): boolean {
  const at = text.lastIndexOf("@");
  if (at < 1 || at > 64 || text.length > 254) return false;
  return (
    /^[\w!#$%&'*+/=?^`{|}~-]+(?:\.[\w!#$%&'*+/=?^`{|}~-]+)*$/.test(
      text.slice(0, at),
    ) &&
    text
      .slice(at + 1)
      .split(".")
      .every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))
  );
}

// RFC 3986, with a scheme. URL.parse is no help: it repairs what it is given.
function isUri(text: string): boolean {
  const match =
    /^[a-z][a-z\d+.-]*:(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/is.exec(
      text,
    );
  if (!match) return false;
  const [, authority, path = "", query = "", fragment = ""] = match;
  const valid = (part: string, refused?: RegExp): boolean =>
    /^(?:[\w\-.~!$&'()*+,;=:@/?]|%[\da-f]{2})*$/i.test(part) &&
    !refused?.test(part);
  if (!valid(path) || !valid(query) || !valid(fragment)) {
    return false;
  }
  if (authority === undefined) return true;
  const at = authority.lastIndexOf("@");
  if (at !== -1 && !valid(authority.slice(0, at), /[@/?]/)) return false;
  const host = /^(?:\[([^\]]*)\]|([^:[\]]*))(?::\d*)?$/.exec(
    authority.slice(at + 1),
  );
  if (!host) return false;
  const [, literal, name = ""] = host;
  if (literal === undefined) return valid(name, /[@/?:]/);
  return (
    (isIPv6(literal) && !literal.includes("%")) ||
    /^v[\da-f]+\.[\w\-.~!$&'()*+,;=:]+$/i.test(literal)
  );
}
