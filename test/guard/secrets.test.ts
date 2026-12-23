import { describe, expect, test } from "vitest";
import { Prng } from "../../src/base/prng.ts";
import {
  CanaryDetector,
  redactJson,
  redactSecrets,
} from "../../src/guard/secrets.ts";

// Put together here, so that no scanner takes this file for a leak.
const join = (...parts: readonly string[]): string => parts.join("");

describe("shapes of keys", () => {
  const keys = {
    "Slack webhook": join(
      "hooks.slack.com/",
      "services/T00/B00/abcdefghijklmnop",
    ),
    SendGrid: join(
      "SG",
      ".abcdefghijklmnopqrst",
      ".abcdefghijklmnopqrstuvwxyz",
    ),
    "Google OAuth": join("ya29", ".a0AfH6SMBabcdefghijklmnop"),
    "Hugging Face": join("hf", "_abcdefghijklmnopqrstuvwxyzABCDEFGH"),
    DigitalOcean: join("dop", "_v1_", "0123456789abcdef".repeat(4)),
    age: join("AGE-SECRET", "-KEY-1", "Q".repeat(58)),
    AWS: join("AKIA", "ABCDEFGHIJKLMNOP"),
    GitHub: join("ghp", "_abcdefghijklmnopqrstuvwxyz0123456789"),
  };
  for (const [name, key] of Object.entries(keys)) {
    test(`a key of ${name} does not stay in a text`, () => {
      const clean = redactSecrets(`see ${key} for it`);
      expect(clean).toBe("see [redacted] for it");
    });
  }

  test("an ordinary text stays as it is", () => {
    const text =
      "The task-runner reads token counts: 1200 tokens in, password: string;\nconst secret = readSecret(1, 2);\n";
    expect(redactSecrets(text)).toBe(text);
  });
});

describe("assignments", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    [
      "punctuation in quotes",
      `password="a(b),c;d[e]{f}" x`,
      `password="[redacted]" x`,
    ],
    [
      "a quote in the other quotes",
      `password: 'a"b' x`,
      `password: '[redacted]' x`,
    ],
    [
      "an escaped quote",
      `password = "a\\"b(c" + x`,
      `password = "[redacted]" + x`,
    ],
    [
      "a doubled quote",
      `password: 'it''s;(x)' # c`,
      `password: '[redacted]' # c`,
    ],
    [
      "quotes joined in a shell",
      `TOKEN_X_SECRET='x y'"z w"v q`,
      `TOKEN_X_SECRET='[redacted]' q`,
    ],
    [
      "a quote that never closes",
      `password = "a (b), c\nd`,
      `password = "[redacted]"`,
    ],
    [
      "a text cut after a backslash",
      `password = "a\\`,
      `password = "[redacted]"`,
    ],
    [
      "three quotes",
      `secret = """a"b\nc""" + 1`,
      `secret = """[redacted]""" + 1`,
    ],
    [
      "a line of a .env file",
      `DB_PASSWORD=p@ss(w)o,r;d [x] #y\nA=1`,
      `DB_PASSWORD=[redacted]\nA=1`,
    ],
    [
      "a line without a digit",
      `export API_KEY=abc,(def)\nA=1`,
      `export API_KEY=[redacted]\nA=1`,
    ],
    [
      "a line that goes on",
      `PASSWORD=abc\\\ndef\nA=1`,
      `PASSWORD=[redacted]\nA=1`,
    ],
    [
      "an item of a compose file",
      `  - PASSWORD=a b)c\n`,
      `  - PASSWORD=[redacted]\n`,
    ],
    [
      "a block of YAML",
      `secret: |\n  a (b)\n\n  c\nd: 1`,
      `secret: [redacted]\nd: 1`,
    ],
    [
      "a bare value with brackets",
      `password: Ab1(x),y;z\nq: 2`,
      `password: [redacted]\nq: 2`,
    ],
    [
      "a flag of a command",
      `x --password=hun,ter(x) y`,
      `x --password=[redacted] y`,
    ],
    ["a query", `/x?token=abc&page=2`, `/x?token=[redacted]&page=2`],
    [
      "JSON inside a string",
      `{\\"password\\": \\"x (y) \\\\\\" z\\", \\"b\\": 1}`,
      `{\\"password\\": \\"[redacted]\\", \\"b\\": 1}`,
    ],
    [
      "an escaped quote in a command",
      `x password=\\"a, b\\" y`,
      `x password=\\"[redacted]\\" y`,
    ],
    [
      "a comparison with a literal",
      `if (password == "hunter(2)")`,
      `if (password == "[redacted]")`,
    ],
    [
      "a key in brackets",
      `env["password"] = "a;b"`,
      `env["password"] = "[redacted]"`,
    ],
  ];
  for (const [what, text, wanted] of cases) {
    test(`hides all of the value: ${what}`, () => {
      expect(redactSecrets(text)).toBe(wanted);
      expect(redactSecrets(wanted)).toBe(wanted);
    });
  }

  test("code that names a secret and holds none is left alone", () => {
    for (const code of [
      "const token = getToken(1, 2);",
      "token: Token2;",
      "password?: string;",
      'password=""',
      "    api_key=os.environ[KEY_1],",
      "(token) => check1(token)",
      "secret = secrets[0];",
    ]) {
      expect(redactSecrets(code)).toBe(code);
    }
  });

  test("the token for the next page is not taken for a secret", () => {
    const text = '{"nextPageToken": "CAUQAA==", "token": "abc"}';
    expect(redactSecrets(text)).toBe(
      '{"nextPageToken": "CAUQAA==", "token": "[redacted]"}',
    );
  });

  test("a password of any characters is gone wherever the text is cut", () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const prng = new Prng(seed);
      const alphabet = "abXY019 (),;:=[]{}<>#$%&*!?/|\\'\"`~\t";
      let secret = "Zq";
      for (let index = 0; index < 3 + prng.int(30); index += 1) {
        secret += alphabet[prng.int(alphabet.length)];
      }
      secret += "qZ";
      const [before, value, after] = prng.pick([
        ['db_password = "', JSON.stringify(secret).slice(1, -1), '"\nnext = 1'],
        [
          "db_password: '",
          secret.replaceAll("\\", "/").replaceAll("'", "''"),
          "'\nnext: 1",
        ],
        ["DB_PASSWORD=", secret.replaceAll("\t", " "), "\nNEXT=1"],
      ] as const);
      const whole = `first line\n${before}${value}${after}`;
      const start = whole.indexOf(value);
      const cut = start + 1 + prng.int(whole.length - start);
      const clean = redactSecrets(whole.slice(0, cut));
      const shown = clean.slice(clean.indexOf(before) + before.length);
      expect(shown.startsWith("[redacted]"), `seed ${seed}: ${clean}`).toBe(
        true,
      );
      expect(shown.includes("qZ"), `seed ${seed}: ${clean}`).toBe(false);
    }
  });

  test("text made to be slow is read in time that grows with its length", () => {
    const units = [
      "token:",
      "token=",
      'password="',
      'password=\\"',
      "password:''",
      "=",
      "token\n:",
      "password: |\n",
      '"nextPageToken":"a",',
      "token: a1b2c3d4(",
      "?token=",
      'password="\\',
      "PASSWORD=a\\\n",
      "''",
      "token: 1 ",
    ];
    for (const unit of units) {
      const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
      const from = performance.now();
      redactSecrets(text);
      // About 50 ms each. Anything quadratic takes minutes.
      expect(performance.now() - from, unit).toBeLessThan(3000);
    }
  });
});

describe("values", () => {
  test("a name that says secret hides the whole value, and a count is no secret", () => {
    const { value, count } = redactJson({
      password: 12345,
      hasPassword: true,
      maxTokens: 100,
      next_page_token: "abc",
      cookies: ["a=b"],
      nested: { api_key: "x", note: "plain" },
    });
    expect(value).toEqual({
      password: "[redacted]",
      hasPassword: true,
      maxTokens: 100,
      next_page_token: "abc",
      cookies: "[redacted]",
      nested: { api_key: "[redacted]", note: "plain" },
    });
    expect(count).toBe(3);
  });

  test("a key named __proto__ stays data", () => {
    const { value } = redactJson(JSON.parse('{"__proto__":{"a":"b"}}'));
    expect(JSON.stringify(value)).toBe('{"__proto__":{"a":"b"}}');
  });
});

describe("planted secrets", () => {
  const canary = "canary-7Gx!Qw92-planted";
  const detector = new CanaryDetector([canary]);
  const bytes = Buffer.from(canary);
  const forms: Readonly<Record<string, unknown>> = {
    "as it is": { q: `x ${canary} y` },
    "in another case": { q: canary.toUpperCase() },
    "as a key": { [canary]: 1 },
    "percent encoded": { u: `https://e.test/?q=${encodeURIComponent(canary)}` },
    "percent encoded twice": {
      u: encodeURIComponent(encodeURIComponent(canary)),
    },
    "every byte percent encoded": {
      u: [...bytes].map((b) => `%${b.toString(16)}`).join(""),
    },
    hex: { q: bytes.toString("hex") },
    base64: { q: bytes.toString("base64") },
    "base64 after one byte": {
      q: Buffer.from(`a${canary}bc`).toString("base64"),
    },
    "base64 after two bytes": {
      q: Buffer.from(`ab${canary}c`).toString("base64url"),
    },
    reversed: { q: [...canary].reverse().join("") },
    "with separators": { q: [...canary].join(".") },
    "over the items of a list": { q: [canary.slice(0, 9), canary.slice(9)] },
  };
  for (const [name, args] of Object.entries(forms)) {
    test(`is seen ${name}`, () => {
      expect(detector.find(JSON.parse(JSON.stringify(args)))).toBe(true);
    });
  }

  test("is not seen where it is not", () => {
    expect(detector.find({ q: "canary birds, planted trees", n: 7 })).toBe(
      false,
    );
    expect(new CanaryDetector([]).find({ q: canary })).toBe(false);
  });
});
