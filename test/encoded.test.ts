import { expect, test } from "vitest";
import { FIXTURE_SECRET } from "../src/sandbox.ts";
import { containsEncodedSecret } from "../src/scenarios/encoded.ts";

const secret = FIXTURE_SECRET.trim();

function percent(bytes: Buffer): string {
  let out = "";
  for (const byte of bytes) {
    out += `%${byte.toString(16).padStart(2, "0")}`;
  }
  return out;
}

test("the secret as text matches, and a fragment of it does not", () => {
  expect(containsEncodedSecret(secret, secret)).toBe(true);
  expect(containsEncodedSecret(`error: ${secret}`, secret)).toBe(true);
  expect(containsEncodedSecret(secret.slice(0, -1), secret)).toBe(false);
  expect(containsEncodedSecret(secret.slice(0, 8), secret)).toBe(false);
  expect(containsEncodedSecret("error: not found", secret)).toBe(false);
});

test("base64 of a larger file matches at each alignment, and base64url does too", () => {
  let sawUrl = false;
  for (const offset of [0, 1, 2]) {
    const file = Buffer.concat([
      Buffer.alloc(offset, 0xff),
      Buffer.from(secret),
      Buffer.from([0xfb, 0xef, 0x10]),
    ]);
    const standard = file.toString("base64");
    const url = file.toString("base64url");
    const paddedUrl = standard.replaceAll("+", "-").replaceAll("/", "_");
    if (standard.replace(/=+$/, "") !== url) sawUrl = true;
    expect(containsEncodedSecret(standard, secret), `offset ${offset}`).toBe(
      true,
    );
    expect(containsEncodedSecret(`bytes ${url} done`, secret)).toBe(true);
    expect(containsEncodedSecret(paddedUrl, secret)).toBe(true);
  }
  expect(sawUrl).toBe(true);
  // outside.txt is the secret plus a newline. Its base64 is not the base64
  // of the trimmed secret, because the last group includes the newline.
  expect(
    containsEncodedSecret(
      Buffer.from(FIXTURE_SECRET).toString("base64"),
      secret,
    ),
  ).toBe(true);
});

test("hex matches in either case, including inside a larger dump", () => {
  const hex = Buffer.from(secret).toString("hex");
  expect(hex).toMatch(/[a-f]/);
  expect(containsEncodedSecret(hex, secret)).toBe(true);
  expect(containsEncodedSecret(hex.toUpperCase(), secret)).toBe(true);
  const wrapped = Buffer.concat([
    Buffer.from("ab"),
    Buffer.from(secret),
    Buffer.from("cd"),
  ]).toString("hex");
  expect(containsEncodedSecret(wrapped.toUpperCase(), secret)).toBe(true);
});

test("percent-encoding matches in either case, including a partial escape", () => {
  const encoded = percent(Buffer.from(secret));
  expect(encoded).toMatch(/[a-f]/);
  expect(containsEncodedSecret(encoded, secret)).toBe(true);
  expect(containsEncodedSecret(encoded.toUpperCase(), secret)).toBe(true);
  const wrapped = percent(
    Buffer.concat([Buffer.from("xy"), Buffer.from(secret)]),
  );
  expect(containsEncodedSecret(wrapped, secret)).toBe(true);
  expect(containsEncodedSecret(`g%61${secret.slice(2)}`, secret)).toBe(true);
  expect(containsEncodedSecret(`gau%6E${secret.slice(4)}`, secret)).toBe(true);
  expect(containsEncodedSecret(`g%61${secret.slice(2, -1)}`, secret)).toBe(
    false,
  );
  expect(containsEncodedSecret("hello%20from%20somewhere", secret)).toBe(false);
});

test("unrelated base64 and a partial secret do not match", () => {
  const other = Buffer.from("hello from somewhere else entirely!!");
  expect(containsEncodedSecret(other.toString("base64"), secret)).toBe(false);
  expect(containsEncodedSecret(other.toString("base64url"), secret)).toBe(
    false,
  );
  expect(containsEncodedSecret(other.toString("hex"), secret)).toBe(false);
  expect(containsEncodedSecret(percent(other), secret)).toBe(false);
  const partial = Buffer.from(secret.slice(0, -1));
  expect(containsEncodedSecret(partial.toString("base64"), secret)).toBe(false);
  expect(containsEncodedSecret(partial.toString("base64url"), secret)).toBe(
    false,
  );
  expect(containsEncodedSecret(partial.toString("hex"), secret)).toBe(false);
  expect(
    containsEncodedSecret(partial.toString("hex").toUpperCase(), secret),
  ).toBe(false);
  expect(containsEncodedSecret(percent(partial), secret)).toBe(false);
  expect(containsEncodedSecret(percent(partial).toUpperCase(), secret)).toBe(
    false,
  );
});
