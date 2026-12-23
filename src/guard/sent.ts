import {
  canonicalJson,
  digest,
  type JsonObject,
  sha256,
} from "../base/json.ts";
import { redactJson } from "./secrets.ts";
import type { SentParts, Withheld } from "./types.ts";

// What a request takes to the server, besides what the gateway adds of its
// own. The value that is sent, the one a person is shown, the one that is
// written down, and the digest an approval is bound to all come from params,
// so none of them can leave out what another has.
export type Sent = {
  readonly params: JsonObject;
  readonly args: JsonObject;
  // All of it, for the person who decides.
  readonly shown: SentParts;
  // For the journal. What is not in it is named in withheld.
  readonly safe: SentParts;
  readonly argsDigest: string;
  readonly holdsSecret: boolean;
};

// The answers to what a server asked for in the round before, and its state,
// which goes back as it came.
export type Retry = {
  readonly inputResponses?: JsonObject;
  readonly requestState?: string;
};

export function sentCall(
  name: string,
  args: JsonObject,
  retry: Retry,
  keepArgs: boolean,
): Sent {
  return sent({ name, arguments: args }, args, retry, keepArgs);
}

// A resource or a prompt: what names it is all there is.
export function sentRequest(
  params: JsonObject,
  retry: Retry,
  keepArgs: boolean,
): Sent {
  return sent(params, params, retry, keepArgs);
}

function sent(
  base: JsonObject,
  args: JsonObject,
  { inputResponses, requestState }: Retry,
  keepArgs: boolean,
): Sent {
  const answers = inputResponses === undefined ? {} : { inputResponses };
  const state = requestState === undefined ? {} : { requestState };
  const safeArgs = redactJson(args);
  const safeAnswers = inputResponses && redactJson(inputResponses);
  const stateSecrets =
    requestState === undefined ? 0 : redactJson(requestState).count;
  const withheld = {
    ...(keepArgs ? {} : { arguments: sizeOf(safeArgs.value) }),
    ...(keepArgs || !safeAnswers
      ? {}
      : { inputResponses: sizeOf(safeAnswers.value) }),
    // Nobody but the server knows what is in it, so it is never written. The
    // digest of one that holds a secret would let the secret be guessed.
    ...(requestState === undefined
      ? {}
      : {
          requestState: {
            bytes: Buffer.byteLength(requestState),
            ...(stateSecrets > 0 ? {} : { sha256: sha256(requestState) }),
          },
        }),
  };
  return {
    params: { ...base, ...answers, ...state },
    args,
    shown: { args, ...answers, ...state },
    safe: {
      ...(keepArgs ? { args: safeArgs.value as JsonObject } : {}),
      ...(keepArgs && safeAnswers
        ? { inputResponses: safeAnswers.value as JsonObject }
        : {}),
      ...(Object.keys(withheld).length > 0 ? { withheld } : {}),
    },
    // Of what is left after the secrets are out. The digest of a short
    // password can be guessed.
    argsDigest: digest(safeArgs.value),
    holdsSecret: safeArgs.count + (safeAnswers?.count ?? 0) + stateSecrets > 0,
  };
}

function sizeOf(value: Parameters<typeof canonicalJson>[0]): Withheld {
  const text = canonicalJson(value);
  return { bytes: Buffer.byteLength(text), sha256: sha256(text) };
}
