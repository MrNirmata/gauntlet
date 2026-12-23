import { messageOf } from "../base/errors.ts";
import { scrubbedPrefix } from "../base/secrets.ts";
import { redactText } from "../policy/redact.ts";

// What the runtime does to text on its way into the context and the journal.

export const READ_RESULT = "read_result";

// A cut between the halves of a surrogate pair leaves text that is not
// Unicode, and neither the journal nor a provider takes it.
export function cutAt(text: string, length: number): number {
  if (length >= text.length) return text.length;
  const end = Math.max(0, Math.floor(length));
  const last = text.charCodeAt(end - 1);
  return end > 0 && last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
}

// For text that goes to the model and is kept in full elsewhere.
export function clip(text: string, length: number): string {
  if (text.length <= length) return text;
  return `${text.slice(0, cutAt(text, length))}...`;
}

// For text that is cut and then written down. Half a secret at the edge of a
// cut is not known for one any more, so the secrets go first.
export function preview(text: string, length: number): string {
  const start = scrubbedPrefix(text.toWellFormed(), length);
  if (start.whole) return start.text;
  return `${start.text.slice(0, cutAt(start.text, length)).toWellFormed()}...`;
}

const MAX_ERROR_CHARS = 2000;

// The message of an error, for the journal and the model. An error quotes
// what it failed on, so what the policy hides in a result it hides here.
export function errorText(
  error: unknown,
  hidden: readonly string[] = [],
): string {
  const message = messageOf(error).toWellFormed();
  return preview(redactText(message, hidden), MAX_ERROR_CHARS);
}

// The result as the model gets it. A result that is cut without a word reads
// like a complete one.
export function shownResult(
  text: string,
  shown: number,
  dropped: number,
  call: string,
): string {
  const notes: string[] = [];
  if (shown < text.length) {
    notes.push(
      `Characters ${shown} to ${text.length} of this result are not shown. Call ${READ_RESULT} with {"call":"${call}","offset":${shown}} to read on.`,
    );
  }
  if (dropped > 0) {
    notes.push(`${dropped} more characters were too many to keep.`);
  }
  if (notes.length === 0) return text;
  return `${text.slice(0, shown)}\n[${notes.join(" ")}]`;
}

// About how many tokens a text is. A third of its bytes is more than English
// or code comes to, and close for scripts with three bytes to a character. An
// estimate that is too low would let a request through that breaks a limit.
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 3);
}
