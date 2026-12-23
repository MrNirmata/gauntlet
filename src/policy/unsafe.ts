// What a helper answers when a text has more than one reading, or a reading
// the tool behind the gateway may not share. The policy then does not say yes
// or no about it, and an undecided rule fails closed.
export type Unclear = { readonly ok: false; readonly why: string };

export function unclear(why: string): Unclear {
  return { ok: false, why };
}

const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const HIDDEN =
  /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]|[^\P{Zs} ]/u;

// The first character that a person reading the text would not see, or that
// ends the text for some readers and not for others.
export function hiddenCharacter(text: string): string | undefined {
  const found = CONTROL.exec(text) ?? HIDDEN.exec(text);
  if (!found) return undefined;
  const code = found[0].codePointAt(0) as number;
  const kind =
    code === 0
      ? "a NUL"
      : CONTROL.test(found[0])
        ? "a control character"
        : "an invisible character";
  return `${kind} (U+${code.toString(16).toUpperCase().padStart(4, "0")})`;
}
