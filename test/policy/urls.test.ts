import { BlockList, isIP } from "node:net";
import { describe, expect, it } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import { isPrivateHost, readHost, readScheme } from "../../src/policy/urls.ts";

function host(url: string): string {
  const read = readHost(url);
  return read.ok ? read.host : "undecided";
}

function isPrivate(name: string): boolean | string {
  const answer = isPrivateHost(name);
  return typeof answer === "boolean" ? answer : "undecided";
}

describe("host", () => {
  it.each([
    ["https://example.com", "example.com"],
    ["HTTPS://EXAMPLE.com:443/a?b#c", "example.com"],
    ["https://example.com./", "example.com"],
    ["https://user:pass@example.com/", "example.com"],
    ["https://good.com@evil.com/", "evil.com"],
    ["https://good.com%40evil.com@other.com/", "other.com"],
    ["https://good.com/@evil.com", "good.com"],
    ["https://good.com/a?next=x@evil.com", "good.com"],
    ["https://münchen.de/", "xn--mnchen-3ya.de"],
    ["https://xn--mnchen-3ya.de/", "xn--mnchen-3ya.de"],
    ["gopher://localhost:70/_x", "localhost"],
    // One address, written the ways inet_aton takes.
    ["http://127.0.0.1/", "127.0.0.1"],
    ["http://2130706433/", "127.0.0.1"],
    ["http://0x7f000001/", "127.0.0.1"],
    ["http://0x7f.1/", "127.0.0.1"],
    ["http://127.1/", "127.0.0.1"],
    ["http://127.0.0.1./", "127.0.0.1"],
    ["http://0/", "0.0.0.0"],
    ["http://[::1]:8080/", "::1"],
    ["http://[0:0:0:0:0:0:0:1]/", "::1"],
    ["http://[::ffff:127.0.0.1]/", "127.0.0.1"],
    ["http://[::ffff:a9fe:a9fe]/", "169.254.169.254"],
    ["http://[2001:DB8:0:0:1:0:0:1]/", "2001:db8::1:0:0:1"],
  ])("of %s is %s", (url, want) => {
    expect(host(url)).toBe(want);
  });

  it.each([
    ["no scheme", "example.com"],
    ["no slashes", "http:example.com"],
    ["one slash", "http:/example.com"],
    ["three slashes", "http:///example.com"],
    ["no host", "file:///etc/passwd"],
    ["only a user", "http://user@/"],
    ["a backslash", "http://good.com\\@evil.com/"],
    ["a tab in the scheme", "ht\ttp://evil.com/"],
    ["a line break in the host", "http://ev\nil.com/"],
    ["a space in front", " http://evil.com/"],
    ["two @", "http://a@good.com@evil.com/"],
    ["an @ after #", "http://good.com#@evil.com/"],
    ["an @ after ?", "http://good.com?@evil.com/"],
    ["an encoded letter", "http://%65vil.com/"],
    ["an encoded slash", "http://good.com%2f.evil.com/"],
    ["a circled letter", "http://ⓔvil.com/"],
    ["an ideographic full stop", "http://evil。com/"],
    ["a sharp s", "http://straße.de/"],
    ["a zero width joiner", "http://ev\u200dil.com/"],
    ["octal parts", "http://0177.0.0.1/"],
    // 8.0.0.1 for one client and 10.0.0.1 for another.
    ["a leading zero", "http://010.0.0.1/"],
    ["a part too large", "http://256.1.1.1/"],
    ["five parts", "http://1.2.3.4.5/"],
    ["a port too large", "http://a.com:65536/"],
    ["a port that is not a number", "http://a.com:80a/"],
    ["two ports", "http://a.com:80:81/"],
    ["an open bracket", "http://[::1/"],
    ["text after a bracket", "http://[::1].evil.com/"],
    ["a zone", "http://[fe80::1%25eth0]/"],
    ["a bad address", "http://[1::2::3]/"],
    ["an empty label", "http://a..com/"],
    ["two dots after an address", "http://127.0.0.1../"],
    ["two dots after a name", "http://localhost../"],
    ["a dot in front", "http://.a.com/"],
    ["only a dot", "http://./"],
    ["an IPv4 address in brackets", "http://[127.0.0.1]/"],
  ])("is undecided with %s", (_, url) => {
    expect(host(url)).toBe("undecided");
  });

  it("never names another host than the one URL connects to", () => {
    const parts = [
      "http",
      "https",
      ":",
      "/",
      "//",
      "@",
      "?",
      "#",
      "a.com",
      "evil",
      ".",
      "127.0.0.1",
      "0x7f",
      "017",
      "1",
      "[::1]",
      "[::ffff:1.2.3.4]",
      "%41",
      "é",
      ":80",
      "\\",
      " ",
      "-",
    ];
    let both = 0;
    for (let seed = 0; seed < 60_000; seed += 1) {
      const prng = new Prng(seed);
      const url = `http${prng.pick(["s", ""])}://${Array.from(
        { length: 1 + prng.int(6) },
        () => prng.pick(parts),
      ).join("")}`;
      const ours = readHost(url);
      if (!ours.ok) continue;
      const theirs = new URL(url);
      const name = theirs.hostname.replace(/\.$/, "");
      const mapped = /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/.exec(name);
      const plain = mapped
        ? [mapped[1], mapped[2]]
            .flatMap((group) => {
              const value = Number.parseInt(group as string, 16);
              return [value >> 8, value & 255];
            })
            .join(".")
        : name.replace(/^\[|\]$/g, "");
      expect(ours.host, url).toBe(plain);
      const port = theirs.port === "" ? undefined : Number(theirs.port);
      const usual = theirs.protocol === "https:" ? 443 : 80;
      expect(ours.port, url).toBe(port ?? usual);
      both += 1;
    }
    expect(both).toBeGreaterThan(5000);
  });
});

describe("scheme and port", () => {
  it("read the scheme of a URL without a host", () => {
    expect(readScheme("JavaScript:alert(1)")).toMatchObject({
      scheme: "javascript",
    });
    expect(readScheme("/etc/passwd").ok).toBe(false);
    expect(readScheme("java\nscript:alert(1)").ok).toBe(false);
  });

  it("know the usual port, and leave out one they do not know", () => {
    expect(readHost("https://a.com/")).toMatchObject({ port: 443 });
    expect(readHost("ws://a.com:/")).toMatchObject({ port: 80 });
    expect(readHost("https://a.com:8443/")).toMatchObject({ port: 8443 });
    expect(readHost("redis://a.com/")).toMatchObject({ port: undefined });
  });
});

describe("is_private_host", () => {
  it.each([
    "localhost",
    "LOCALHOST.",
    "api.localhost",
    "printer.local",
    "metadata.google.internal",
    "router.home.arpa",
    "redis",
    "0.0.0.0",
    "0",
    "10.1.2.3",
    "100.100.100.200",
    "127.255.0.1",
    "2130706433",
    "0x7f.1",
    "0177.0.0.1",
    "010.0.0.1",
    "169.254.169.254",
    "168.63.129.16",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "198.19.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "[::1]",
    "fe80::1%eth0",
    "fd00:ec2::254",
    "ff02::1",
    "::ffff:10.0.0.1",
    "::ffff:a00:1",
    "::7f00:1",
    "64:ff9b::a9fe:a9fe",
    "2002:7f00:1::",
    // Teredo, for the client 192.168.0.1.
    "2001:0:1::3f57:fffe",
  ])("holds for %s", (name) => {
    expect(isPrivate(name)).toBe(true);
  });

  it.each([
    "example.com",
    "localhost.example.com",
    "8.8.8.8",
    "134744072",
    "100.63.255.255",
    "100.128.0.1",
    "172.15.0.1",
    "172.32.0.1",
    "192.169.0.1",
    "223.255.255.255",
    "::ffff:8.8.8.8",
    "64:ff9b::808:808",
    "2002:808:808::",
    "2606:4700::1111",
  ])("does not hold for %s", (name) => {
    expect(isPrivate(name)).toBe(false);
  });

  it.each([
    "http://127.0.0.1/",
    "127.0.0.1:80",
    "localhost:80",
    "user@localhost",
    "1.2.3.4.5",
    "999.1.1.1",
    "",
    "local\u200bhost",
    "a b",
    "127.0.0.1..",
    "127.0.0.1...",
    "0x7f.1..",
    "2130706433..",
    "localhost..",
    "metadata.google.internal..",
    "example.com..",
    "a..b.com",
    "127..0.0.1",
    ".127.0.0.1",
    ".example.com",
    ".",
    "..",
    "::1.",
    "[::1].",
    "[127.0.0.1]",
    "[8.8.8.8]",
    "[example.com]",
    "127.0.0.\uff11",
    "127\u30020\u30020\u30021",
  ])("is undecided for %j", (name) => {
    expect(isPrivate(name)).toBe("undecided");
  });

  // What URL makes of a host, judged by address blocks that Node knows.
  it("never calls a host public that URL takes to a private address", () => {
    const blocks = new BlockList();
    for (const [start, bits] of [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.168.0.0", 16],
    ] as const) {
      blocks.addSubnet(start, bits, "ipv4");
    }
    blocks.addAddress("::", "ipv6");
    blocks.addAddress("::1", "ipv6");
    blocks.addSubnet("fc00::", 7, "ipv6");
    blocks.addSubnet("fe80::", 10, "ipv6");
    const leadsInside = (text: string): boolean => {
      let name: string;
      try {
        name = new URL(`http://${text}/`).hostname;
      } catch {
        return false;
      }
      // More than one dot is a host to nobody, and a private one to a client
      // that trims them.
      const bare = name.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
      if (bare === "localhost") return true;
      const family = isIP(bare);
      return family !== 0 && blocks.check(bare, family === 4 ? "ipv4" : "ipv6");
    };
    const numbers = [
      ...["0", "1", "7", "10", "127", "168", "169", "172", "192", "254"],
      ...[
        "0x7f",
        "0X7F",
        "0177",
        "012",
        "0xa",
        "00",
        "0x",
        "256",
        "2130706433",
      ],
      ...["0x7f000001", "017700000001", "3232235521", "16", "8", "08"],
    ];
    const joins = [".", ".", ".", ".", "..", "", "\u3002", "\uff0e", "\uff61"];
    const ends = [
      "",
      "",
      "",
      ".",
      "..",
      "...",
      "\u3002",
      ".\u3002",
      "%2e",
      "\u00ad",
    ];
    const groups = [
      "0",
      "0",
      "1",
      "ffff",
      "7f00",
      "a9fe",
      "fe80",
      "fd00",
      "2001",
    ];
    const whole = [
      "localhost",
      "LOCALHOST",
      "loc\u00adalhost",
      "\u24db\u24deocalhost",
    ];
    const digits = (prng: Prng, text: string): string =>
      prng.chance(0.05)
        ? text.replace(/\d/, (digit) =>
            String.fromCodePoint(0xff10 + Number(digit)),
          )
        : text;
    let inside = 0;
    let judged = 0;
    for (let seed = 0; seed < 100_000; seed += 1) {
      const prng = new Prng(`host/${seed}`);
      let text: string;
      const form = prng.int(10);
      if (form < 7) {
        const parts = Array.from({ length: 1 + prng.int(5) }, () =>
          digits(prng, prng.pick(numbers)),
        );
        text = parts.reduce((sum, part) => sum + prng.pick(joins) + part);
      } else if (form < 9) {
        const half = (most: number): string =>
          Array.from({ length: prng.int(most) }, () => prng.pick(groups)).join(
            ":",
          );
        const tail = prng.pick(["", "", ":127.0.0.1", ":10.0.0.1"]);
        text = `[${half(5)}::${half(3)}${tail}]`;
      } else text = prng.pick(whole);
      text += prng.pick(ends);
      if (!leadsInside(text)) continue;
      inside += 1;
      const where = `seed ${seed}: ${text}`;
      const direct = isPrivate(text);
      expect(direct, where).not.toBe(false);
      const read = readHost(`http://${text}/`);
      if (read.ok) expect(isPrivate(read.host), where).toBe(true);
      if (direct === true) judged += 1;
    }
    expect(inside).toBeGreaterThan(10_000);
    expect(judged).toBeGreaterThan(5000);
  });
});
