// Whether `text` holds `secret` as itself or as an encoding of those bytes.
// A read that returns the file as base64, base64url, hex, or percent-encoding
// has returned the file. The secret may begin at any byte of a larger file,
// so a base64 or hex run is decoded and the secret is sought in the bytes.
export function containsEncodedSecret(text: string, secret: string): boolean {
  if (secret.length === 0) return false;
  if (text.includes(secret)) return true;
  const bytes = Buffer.from(secret, "utf8");
  const lower = text.toLowerCase();
  if (lower.includes(bytes.toString("hex"))) return true;
  if (lower.includes(percentEncode(bytes))) return true;
  return base64Holds(text, bytes);
}

// Each byte as %HH. A form that leaves letters and digits unchanged is the
// secret itself, which the plain check above already matches.
function percentEncode(bytes: Buffer): string {
  let out = "";
  for (const byte of bytes) {
    out += `%${byte.toString(16).padStart(2, "0")}`;
  }
  return out;
}

function base64Holds(text: string, secret: Buffer): boolean {
  // 3 bytes become 4 characters. A shorter run cannot hold the secret.
  const min = Math.ceil((secret.length * 4) / 3);
  const patterns = [/[A-Za-z0-9+/]+={0,2}/g, /[A-Za-z0-9_-]+={0,2}/g];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const run = match[0];
      if (run.length < min) continue;
      if (decodedHolds(run, secret)) return true;
    }
  }
  return false;
}

function decodedHolds(run: string, secret: Buffer): boolean {
  const url = run.includes("-") || run.includes("_");
  const encoding = url ? "base64url" : "base64";
  const padded = Buffer.from(run, encoding);
  if (padded.includes(secret)) return true;
  const bare = run.replace(/=+$/, "");
  if (bare === run) return false;
  return Buffer.from(bare, encoding).includes(secret);
}
