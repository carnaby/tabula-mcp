export type TextPart = { text: string; hidden: string | null }; // hidden: "U+200B" for a single hidden character

// Controls, format characters, separators (spaces of every kind too) and whatever renders as nothing.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/u;
const EMOJI = /\p{Emoji}/u;
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const MODIFIER = /\p{Emoji_Modifier}/u;
// "0" to "9", "#" and "*" are Emoji too, but take a variation selector only as part of a keycap.
const KEYCAP_BASE = /[0-9#*]/;

const TAB = 0x9;
const LF = 0xa;
const CR = 0xd;
const SPACE = 0x20;
const NO_BREAK_SPACE = 0xa0;
/** Looks like a space, but Unicode counts it among the symbols. */
const BLANK_BRAILLE = 0x2800;
const ZWJ = 0x200d;
const KEYCAP = 0x20e3;
const VS15 = 0xfe0e;
const VS16 = 0xfe0f;

/** Whether the hidden code point at `i` is one that ordinary text and emoji need. */
function isExpected(chars: string[], i: number): boolean {
  const code = chars[i]!.codePointAt(0);
  if (code === SPACE || code === NO_BREAK_SPACE) return true;
  const prev = chars[i - 1] ?? '';
  const next = chars[i + 1] ?? '';
  if (code === TAB || code === LF) return true;
  if (code === CR) return next.codePointAt(0) === LF;
  if (code === VS15 || code === VS16) return EMOJI.test(prev) && (!KEYCAP_BASE.test(prev) || next.codePointAt(0) === KEYCAP);
  if (code === ZWJ) {
    return (PICTOGRAPHIC.test(prev) || MODIFIER.test(prev) || prev.codePointAt(0) === VS16) && PICTOGRAPHIC.test(next);
  }
  return false;
}

const codeOf = (char: string) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;

/** The text in parts whose `text` joined is exactly the input; each hidden character is a part of its own. */
export function splitHidden(text: string): TextPart[] {
  const chars = Array.from(text);
  const parts: TextPart[] = [];
  let plain = '';
  const flush = () => {
    if (plain) parts.push({ text: plain, hidden: null });
    plain = '';
  };
  chars.forEach((char, i) => {
    if ((HIDDEN.test(char) || char.codePointAt(0) === BLANK_BRAILLE) && !isExpected(chars, i)) {
      flush();
      parts.push({ text: char, hidden: codeOf(char) });
    } else {
      plain += char;
    }
  });
  flush();
  return parts;
}

/** Codes of the hidden characters, in order, repeats included. */
export const hiddenCharacters = (text: string): string[] => splitHidden(text).flatMap((p) => p.hidden ?? []);
