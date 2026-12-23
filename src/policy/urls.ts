import { domainToASCII } from "node:url";
import { hiddenCharacter, type Unclear, unclear } from "./unsafe.ts";

// The reader accepts only what every parser reads the same way. Most tricks
// with URLs are a text that the check and the client take apart differently,
// so a text like that has no host here.

export type HostPart = {
  readonly ok: true;
  // Lower case, punycode, no trailing dot, no brackets. An address is in its
  // usual notation, and an IPv4 address inside an IPv6 one is the IPv4 one.
  readonly host: string;
  readonly port: number | undefined;
};
export type SchemePart = { readonly ok: true; readonly scheme: string };

const MAX_URL_CHARS = 65_536;
const MAX_HOST_CHARS = 253;

const DEFAULT_PORTS: ReadonlyMap<string, number> = new Map([
  ["http", 80],
  ["ws", 80],
  ["https", 443],
  ["wss", 443],
  ["ftp", 21],
]);

export function readScheme(url: string): SchemePart | Unclear {
  if (url.length > MAX_URL_CHARS) return unclear("is too long for a URL");
  const hidden = hiddenCharacter(url);
  if (hidden) return unclear(`holds ${hidden}`);
  if (/[ \\]/.test(url)) return unclear("holds a space or a backslash");
  const found = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url);
  if (!found) return unclear("is not an absolute URL");
  return { ok: true, scheme: (found[1] as string).toLowerCase() };
}

export function readHost(url: string): HostPart | Unclear {
  const read = readScheme(url);
  if (!read.ok) return read;
  const rest = url.slice(read.scheme.length + 1);
  // Browsers forgive http:host and http:///host. Other clients do not.
  if (!rest.startsWith("//")) return unclear("has no // after its scheme");
  const [authority = ""] = rest.slice(2).split(/[/?#]/, 1);
  const tail = rest.slice(2 + authority.length);
  if (authority === "") return unclear("has no host");
  if (!tail.startsWith("/") && tail.includes("@")) {
    return unclear("has an @ after ? or #, where some parsers look for a host");
  }
  const parts = authority.split("@");
  if (parts.length > 2) return unclear("has more than one @ before its path");
  if (parts.length === 2 && /[[\]]/.test(parts[0] as string)) {
    return unclear("has a bracket before its @");
  }
  const place = parts.at(-1) as string;
  const split = /^(\[[^\]]*\]|[^:[\]]*)(?::(\d{0,5}))?$/.exec(place);
  if (!split) return unclear("has a host and port that do not read as such");
  const digits = split[2] ?? "";
  const port = digits === "" ? DEFAULT_PORTS.get(read.scheme) : Number(digits);
  if (port !== undefined && port > 65_535) {
    return unclear("has a port above 65535");
  }
  const host = readHostName(split[1] as string);
  if (!host.ok) return host;
  return { ok: true, host: host.host, port };
}

type Name = { readonly ok: true; readonly name: string };

// The one place where a host that is not in brackets gets its plain form:
// ASCII, lower case, and without the dot that marks a full name. A second dot
// is not dropped. Clients that trim every dot reach the host in front of
// them, and others fail.
function plainName(text: string): Name | Unclear {
  let name = text;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: this is the ASCII range.
  if (!/^[\x00-\x7f]*$/.test(text)) {
    // Clients map these to plain letters and dots, or disagree about them.
    if (
      text.normalize("NFKC") !== text.normalize("NFC") ||
      /[\u3002\u00df\u1e9e\u03c2]/.test(text)
    ) {
      return unclear("has a host that turns into another one when normalised");
    }
    name = domainToASCII(text);
  }
  name = name.toLowerCase();
  if (name.endsWith(".")) name = name.slice(0, -1);
  if (name === "") return unclear("has no host");
  if (/^\.|\.\.|\.$/.test(name))
    return unclear("has a host with an empty part");
  if (
    name.length > MAX_HOST_CHARS ||
    !/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(name)
  ) {
    return unclear("has characters in its host that a host does not have");
  }
  return { ok: true, name };
}

function readHostName(
  text: string,
): { readonly ok: true; readonly host: string } | Unclear {
  if (text.startsWith("[")) {
    const address = parseIpv6(text.slice(1, -1));
    if (!address) return unclear("has an IPv6 address that does not parse");
    const inner = mappedIpv4(address);
    return {
      ok: true,
      host: inner === undefined ? formatIpv6(address) : formatIpv4(inner),
    };
  }
  const plain = plainName(text);
  if (!plain.ok) return plain;
  const { name } = plain;
  if (!endsInNumber(name)) return { ok: true, host: name };
  const [address, ...others] = ipv4Readings(name);
  if (address === undefined) {
    return unclear("has an IPv4 address that does not parse");
  }
  if (others.length > 0) {
    return unclear(
      "has an IPv4 part that starts with 0, octal for some clients and decimal for others",
    );
  }
  return { ok: true, host: formatIpv4(address) };
}

function endsInNumber(name: string): boolean {
  return /(?:^|\.)(?:\d+|0x[0-9a-f]*)$/.test(name);
}

// Every address a client may take the text for, without repeats. Four parts,
// or fewer with the last one filling the rest. A part is decimal, hex after
// 0x, and octal after 0 for clients that follow inet_aton.
function ipv4Readings(name: string): number[] {
  const parts = name.split(".");
  if (parts.length > 4) return [];
  const readings = [true, false].map((octal) => {
    let address = 0;
    for (const [index, part] of parts.entries()) {
      let value: number;
      if (/^0x[0-9a-f]+$/.test(part)) value = Number.parseInt(part, 16);
      else if (!/^\d+$/.test(part)) return undefined;
      else if (octal && part.length > 1 && part.startsWith("0")) {
        if (/[89]/.test(part)) return undefined;
        value = Number.parseInt(part, 8);
      } else value = Number.parseInt(part, 10);
      const last = index === parts.length - 1;
      const room = last ? 256 ** (4 - index) : 256;
      if (value >= room) return undefined;
      address = address * room + value;
    }
    return address;
  });
  return [...new Set(readings)].filter((item) => item !== undefined);
}

function formatIpv4(address: number): string {
  return [24, 16, 8, 0].map((shift) => (address >>> shift) & 255).join(".");
}

type Ipv6 = readonly number[];

function parseIpv6(text: string): Ipv6 | undefined {
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const read = (half: string, last: boolean): number[] | undefined => {
    if (half === "") return [];
    const groups: number[] = [];
    const parts = half.split(":");
    for (const [index, part] of parts.entries()) {
      if (/^[0-9a-fA-F]{1,4}$/.test(part)) {
        groups.push(Number.parseInt(part, 16));
        continue;
      }
      // Dotted decimal, at the very end, with no leading zeros.
      const octets = part.split(".");
      const plain =
        octets.length === 4 &&
        octets.every((item) => /^(0|[1-9]\d{0,2})$/.test(item)) &&
        octets.every((item) => Number(item) < 256);
      if (!plain || !last || index !== parts.length - 1) return undefined;
      const [a, b, c, d] = octets.map(Number) as [
        number,
        number,
        number,
        number,
      ];
      groups.push(a * 256 + b, c * 256 + d);
    }
    return groups;
  };
  const head = read(halves[0] as string, halves.length === 1);
  const tail = halves.length === 2 ? read(halves[1] as string, true) : [];
  if (!head || !tail) return undefined;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function formatIpv6(address: Ipv6): string {
  // The longest run of zeros, the first of equals, and no run of one.
  let best = { at: -1, length: 1 };
  let run = { at: 0, length: 0 };
  address.forEach((group, index) => {
    run =
      group === 0
        ? { at: run.length === 0 ? index : run.at, length: run.length + 1 }
        : { at: 0, length: 0 };
    if (run.length > best.length) best = run;
  });
  const hex = address.map((group) => group.toString(16));
  if (best.at === -1) return hex.join(":");
  return `${hex.slice(0, best.at).join(":")}::${hex.slice(best.at + best.length).join(":")}`;
}

function low32(address: Ipv6): number {
  return (address[6] as number) * 65_536 + (address[7] as number);
}

function mappedIpv4(address: Ipv6): number | undefined {
  const mapped =
    address.slice(0, 5).every((group) => group === 0) && address[5] === 0xffff;
  return mapped ? low32(address) : undefined;
}

// Blocks that IANA lists as not globally reachable, multicast, and the
// reserved top of the space. Cloud metadata services live in 169.254.0.0/16,
// 100.64.0.0/10, and 192.0.0.0/24. Azure's answers on an address that is
// public by its number.
const PRIVATE_IPV4: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
  ["168.63.129.16", 32],
];

const PRIVATE_BLOCKS = PRIVATE_IPV4.map(([start, bits]) => {
  const base = start
    .split(".")
    .reduce((sum, part) => sum * 256 + Number(part), 0);
  return { base, size: 2 ** (32 - bits) };
});

function isPrivateIpv4(address: number): boolean {
  return PRIVATE_BLOCKS.some(
    ({ base, size }) => address >= base && address < base + size,
  );
}

function isPrivateIpv6(address: Ipv6): boolean {
  const [a, b, c, d, e, f] = address as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (a === 0 && b === 0 && c === 0 && d === 0) {
    // ::, ::1, the mapped form, and the old compatible form.
    if (e === 0 && (f === 0 || f === 0xffff)) {
      return isPrivateIpv4(low32(address));
    }
    return true;
  }
  if (a === 0x64 && b === 0xff9b) {
    return c !== 0 || isPrivateIpv4(low32(address));
  }
  if (a === 0x2002) return isPrivateIpv4(b * 65_536 + c);
  if (a === 0x2001) {
    // Teredo writes the client's address inverted.
    if (b === 0) return isPrivateIpv4(~low32(address) >>> 0);
    return b === 0xdb8 || b < 0x200;
  }
  // Only 2000::/3 is given out. Unique local, link-local, site-local, and
  // multicast are all outside it.
  return a < 0x2000 || a > 0x3fff;
}

// A name that means a machine near the client by its form alone. What a
// public name resolves to is not looked up.
const PRIVATE_SUFFIXES = [
  "localhost",
  "localdomain",
  "local",
  "internal",
  "intranet",
  "lan",
  "home",
  "corp",
  "home.arpa",
  "test",
];

export function isPrivateHost(host: string): boolean | Unclear {
  // Room for the brackets and the zone of an address.
  if (host.length > 2 * MAX_HOST_CHARS)
    return unclear("is too long for a host");
  const hidden = hiddenCharacter(host);
  if (hidden) return unclear(`holds ${hidden}`);
  const bracketed = /^\[(.*)\]$/.exec(host)?.[1];
  const inner = bracketed ?? host;
  if (inner.includes(":") && !inner.includes("/")) {
    // A zone names the interface, not another address.
    const address = parseIpv6(inner.replace(/%.*$/, ""));
    if (address) return isPrivateIpv6(address);
  }
  if (bracketed !== undefined) {
    return unclear("has brackets around something else than an IPv6 address");
  }
  if (/[/:@?#\\ ]/.test(host)) {
    return unclear("is not a host alone; take it from a URL with host(url)");
  }
  const plain = plainName(host);
  if (!plain.ok) return plain;
  const { name } = plain;
  if (endsInNumber(name)) {
    const readings = ipv4Readings(name);
    if (readings.length === 0) return unclear("is not an address");
    return readings.some(isPrivateIpv4);
  }
  // A name without a dot is completed from the client's own search list.
  if (!name.includes(".")) return true;
  return PRIVATE_SUFFIXES.some((suffix) => name.endsWith(`.${suffix}`));
}
