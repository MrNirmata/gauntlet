import { describe, expect, it } from "vitest";
import { scrubbedPrefix, scrubSecrets } from "../../src/base/secrets.ts";

const LIMIT = 4096;

describe("scrubbing", () => {
  it.each([
    ["Authorization: ApiKey hunter2", "Authorization: [redacted]"],
    [
      "Authorization: AWS4-HMAC-SHA256 Credential=hunter2/x, Signature=hunter2\nHost: a",
      "Authorization: [redacted]\nHost: a",
    ],
    [
      '{"authorization":"Digest u=\\"hunter2\\", r=\\"hunter2\\"","a":1}',
      '{"authorization":"[redacted]","a":1}',
    ],
    [
      '{\\"authorization\\":\\"Basic hunter2\\",\\"a\\":1}',
      '{\\"authorization\\":\\"[redacted]\\",\\"a\\":1}',
    ],
    [
      '{"path":"a","password":"hunt\\"er2","password":"hunter2"}',
      '{"path":"a","password":"[redacted]","password":"[redacted]"}',
    ],
    [
      '{"tokens":["hunter2"],"inputTokens":12}',
      '{"tokens":"[redacted]","inputTokens":12}',
    ],
    [
      '{"nextPageToken":"CAUQAA==","progressToken":"p1","sync_token":"s","token":"hunter2"}',
      '{"nextPageToken":"CAUQAA==","progressToken":"p1","sync_token":"s","token":"[redacted]"}',
    ],
    [
      '{"facebookPageToken":"hunter2","data_sync_token":"hunter2","SYNC_TOKEN":"hunter2","homepage-token":"hunter2"}',
      '{"facebookPageToken":"[redacted]","data_sync_token":"[redacted]","SYNC_TOKEN":"[redacted]","homepage-token":"[redacted]"}',
    ],
    [
      '{"NextContinuationToken":"a","prevPageToken":"b","next_token":"c"}',
      '{"NextContinuationToken":"a","prevPageToken":"b","next_token":"c"}',
    ],
    // Cut short, the way a model that ran out of tokens leaves it.
    ['{"api_key":"hunt', '{"api_key":"[redacted]"'],
    [
      '[{"args":"{\\"token\\":\\"hunt"},{"args":"{\\"token\\":\\"hunter2\\"}"}]',
      '[{"args":"{\\"token\\":\\"[redacted]\\""},{"args":"{\\"token\\":\\"[redacted]\\"}"}]',
    ],
    [
      '[{"args":"{\\"tokens\\":[\\"hunt"},{"args":"{\\"token\\":\\"hunter2\\"}"}]',
      '[{"args":"{\\"tokens\\":\\"[redacted]\\""},{"args":"{\\"token\\":\\"[redacted]\\"}"}]',
    ],
    ['{"tokens":["a]b",["hunt', '{"tokens":"[redacted]"'],
    [
      '{"users":[{"name":"me","password":"hunter2"}],"n":[1,2]}',
      '{"users":[{"name":"me","password":"[redacted]"}],"n":[1,2]}',
    ],
    [
      '{\\"tokens\\":[\\"hunter2\\"],\\"a\\":[1]}',
      '{\\"tokens\\":\\"[redacted]\\",\\"a\\":[1]}',
    ],
    [
      '{"password":"","secret":{"type":"string"}}',
      '{"password":"","secret":{"type":"string"}}',
    ],
    [
      "session-eyJhbGciOiJI.eyJzdWIiOiIx.c2ln, www.example.com",
      "session-[redacted], www.example.com",
    ],
    [
      "aaaaaaaaaaaa.bbbbbbbbbb.eyJhbGciOiJI.eyJzdWIiOiIx.c2ln",
      "aaaaaaaaaaaa.bbbbbbbbbb.[redacted]",
    ],
    [
      '{"args":"{\\"api_key\\":\\"hunter\\\\\\"2\\",\\"x\\":1}"}',
      '{"args":"{\\"api_key\\":\\"[redacted]\\",\\"x\\":1}"}',
    ],
  ])("cleans %s and leaves the rest as it was", (text, clean) => {
    expect(scrubSecrets(text)).toBe(clean);
  });

  // A quadratic pattern takes seconds on each of these.
  it("takes no time to speak of on text made to be slow", () => {
    const parts = [
      "eyJ-",
      "eyJ.",
      '"token":[',
      '"token":"',
      '\\"token\\":\\"\\\\',
      "eyJaaaaaaaa.",
      "://a",
      '\\"',
      '"',
      '"a":',
      '\\"a\\":\\"',
      'authorization:"',
      '"a":[',
      "-----BEGIN PRIVATE KEY-----",
    ];
    for (const part of parts) {
      const text = part.repeat(Math.ceil(400_000 / part.length));
      const start = performance.now();
      scrubSecrets(text);
      expect(performance.now() - start, part).toBeLessThan(500);
    }
  });
});

describe("the start of a long text", () => {
  // Every redaction makes the text shorter, so what was at the edge of the
  // part that is read moves towards the part that is returned.
  it("never holds part of a secret, wherever the cut falls", () => {
    const filler = `sk-${"a".repeat(200)} `;
    for (let shift = 0; shift < 80; shift += 1) {
      const lead = filler.repeat(60).slice(0, 10_240 - 40 + shift);
      const text = `${lead} https://me:hunter2hunter2hunter2@example.com/ ${"x".repeat(9000)}`;
      expect(scrubbedPrefix(text, LIMIT).text, `shift ${shift}`).not.toMatch(
        /hunter|me:/,
      );
    }
  });

  it("does not show a secret that is longer than what is read", () => {
    const long = "h".repeat(60_000);
    const short = "h".repeat(20);
    for (const token of [
      `eyJ${long}.${long}.${long}`,
      `session-eyJ${long}`,
      `eyJ${short}.${long}.x`,
      `eyJ${short}.${short}.${long}`,
    ]) {
      const { text } = scrubbedPrefix(`a ${token} b`, LIMIT);
      expect(text, token.slice(0, 60)).not.toContain("hhh");
    }
    expect(
      scrubbedPrefix(`get https://me:${long}@x/ b`, LIMIT).text,
    ).not.toContain("hhh");
  });

  it("is the whole text when that fits, and says when it is not", () => {
    expect(scrubbedPrefix("plain", LIMIT)).toEqual({
      text: "plain",
      whole: true,
    });
    expect(scrubbedPrefix("y".repeat(LIMIT + 1), LIMIT)).toEqual({
      text: "y".repeat(LIMIT),
      whole: false,
    });
    expect(scrubbedPrefix("y".repeat(50_000), LIMIT)).toEqual({
      text: "y".repeat(LIMIT),
      whole: false,
    });
  });
});
