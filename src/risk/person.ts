import { GauntletError } from "../base/errors.ts";

const MAX_NAME = 80;
// What this layer signs with when it acts by itself.
export const AUTOMATIC = "risk";

// A name is a claim and not a proof. Whoever calls this layer has to know who
// is asking. What can be checked here is that a name is there, that it is not
// the machine's, and that two of them are not one person spelled twice.
export function requirePerson(name: string): string {
  if (
    typeof name !== "string" ||
    name.length > MAX_NAME ||
    !/^[\p{L}\p{N}][\p{L}\p{N} ._@+-]*$/u.test(name)
  ) {
    throw new GauntletError(
      "invalid-argument",
      `this needs the name of a person, 1 to ${MAX_NAME} letters, digits, spaces, or ._@+-`,
    );
  }
  if (isSamePerson(name, AUTOMATIC)) {
    throw new GauntletError("denied", `${AUTOMATIC} is not a person`);
  }
  return name;
}

function isSamePerson(a: string, b: string): boolean {
  return plain(a) === plain(b);
}

function plain(name: string): string {
  return name.normalize("NFKC").toLowerCase().replaceAll(/\s+/g, "");
}

export function requireSecondPerson(name: string, first: string): string {
  requirePerson(name);
  if (isSamePerson(name, first)) {
    throw new GauntletError(
      "denied",
      `${name} asked for this and cannot be the one who approves it`,
    );
  }
  return name;
}
