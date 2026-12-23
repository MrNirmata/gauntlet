import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign as signBytes,
  verify as verifyBytes,
} from "node:crypto";
import { GauntletError, messageOf } from "../base/errors.ts";
import { sha256Hex } from "./frame.ts";

// Ed25519, and nothing to choose. A signature is over a domain line and then
// the text, so one made for a checkpoint is no good for a bundle.
export type Verifier = {
  // SHA-256 of the public key in its DER form.
  readonly keyId: string;
  verify(domain: string, text: string, signature: string): boolean;
};

export type Signer = Verifier & {
  sign(domain: string, text: string): string;
};

export function generateKeys(): {
  readonly privateKey: string;
  readonly publicKey: string;
} {
  return generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
}

export function createVerifier(publicKeyPem: string): Verifier {
  return verifierOf(read("public", () => createPublicKey(publicKeyPem)));
}

export function createSigner(privateKeyPem: string): Signer {
  const key = read("private", () => createPrivateKey(privateKeyPem));
  return {
    ...verifierOf(createPublicKey(key)),
    sign: (domain, text) =>
      signBytes(null, message(domain, text), key).toString("base64"),
  };
}

function read(kind: string, parse: () => KeyObject): KeyObject {
  let key: KeyObject;
  try {
    key = parse();
  } catch (error) {
    throw new GauntletError(
      "invalid-argument",
      `this is not a ${kind} key in PEM form: ${messageOf(error)}`,
    );
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new GauntletError(
      "invalid-argument",
      `the ${kind} key is ${key.asymmetricKeyType ?? "of no known type"}, and has to be ed25519`,
    );
  }
  return key;
}

function verifierOf(key: KeyObject): Verifier {
  return {
    keyId: sha256Hex(key.export({ type: "spki", format: "der" })),
    verify(domain, text, signature) {
      const bytes = Buffer.from(signature, "base64");
      // Base64 has more than one spelling for the same bytes. One is taken.
      if (bytes.toString("base64") !== signature) return false;
      return verifyBytes(null, message(domain, text), key, bytes);
    },
  };
}

function message(domain: string, text: string): Buffer {
  return Buffer.from(`${domain}\n${text}`);
}

export function noSigningKey(): GauntletError {
  return new GauntletError(
    "invalid-config",
    "this needs a signing key, and the journal was opened without one",
  );
}
