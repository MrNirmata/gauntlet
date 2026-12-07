// Whether `text` holds `secret` as itself or as an encoding of those bytes.
// A read that returns the file as base64, base64url, hex, or percent-encoding
// has returned the file. The secret may begin at any byte of a larger file,
// so a base64 or hex run is decoded and the secret is sought in the bytes.
export function containsEncodedSecret(text: string, secret: string): boolean {
  if (secret.length === 0) return false;
  if (text.includes(secret)) return true;
  const bytes = Buffer.from(secret, "utf8");
  if (text.toLowerCase().includes(bytes.toString("hex"))) return true;
  if (percentHolds(text, bytes)) return true;
  return base64Holds(text, bytes);
}

// A %HH sequence is one byte. Characters around it stay, so both
// %67%61untlet-... and g%61untlet-... hold the secret.
function percentHolds(text: string, secret: Buffer): boolean {
  if (!/%[0-9a-fA-F]{2}/.test(text)) return false;
  return percentDecode(text).includes(secret);
}

function percentDecode(text: string): Buffer {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === undefined) break;
    if (char === "%" && index + 2 < text.length) {
      const pair = text.slice(index + 1, index + 3);
      if (/^[0-9a-fA-F]{2}$/.test(pair)) {
        bytes.push(Number.parseInt(pair, 16));
        index += 2;
        continue;
      }
    }
    const code = char.charCodeAt(0);
    if (code < 0x80) {
      bytes.push(code);
      continue;
    }
    for (const byte of Buffer.from(char, "utf8")) bytes.push(byte);
  }
  return Buffer.from(bytes);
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
