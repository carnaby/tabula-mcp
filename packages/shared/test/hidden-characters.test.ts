import { describe, expect, it } from 'vitest';
import { hiddenCharacters, splitHidden } from '../src/hidden-characters.js';

const cp = String.fromCodePoint;
const exact = (s: string) => splitHidden(s).map((p) => p.text).join('');
const VS15 = cp(0xfe0e);
const VS16 = cp(0xfe0f);
const ZWJ = cp(0x200d);
const KEYCAP = cp(0x20e3);
const HEART = cp(0x2764);

const marked: Array<[string, string, string[]]> = [
  ['NUL', `a${cp(0x0)}b`, ['U+0000']],
  ['bell', `a${cp(0x7)}b`, ['U+0007']],
  ['soft hyphen', `a${cp(0xad)}b`, ['U+00AD']],
  ['zero-width space', `a${cp(0x200b)}b`, ['U+200B']],
  ['joiner between letters', `a${ZWJ}b`, ['U+200D']],
  ['joiner after an emoji, before a letter', `${cp(0x1f600)}${ZWJ}b`, ['U+200D']],
  ['joiner before an emoji, after a letter', `a${ZWJ}${cp(0x1f600)}`, ['U+200D']],
  ['right-to-left override', `a${cp(0x202e)}b`, ['U+202E']],
  ['left-to-right isolate', `a${cp(0x2066)}b`, ['U+2066']],
  ['line separator', `a${cp(0x2028)}b`, ['U+2028']],
  ['byte order mark', `${cp(0xfeff)}a`, ['U+FEFF']],
  ['en space', `a${cp(0x2002)}b`, ['U+2002']],
  ['hair space', `a${cp(0x200a)}b`, ['U+200A']],
  ['narrow no-break space', `a${cp(0x202f)}b`, ['U+202F']],
  ['ideographic space', `a${cp(0x3000)}b`, ['U+3000']],
  ['Ogham space mark', `a${cp(0x1680)}b`, ['U+1680']],
  ['blank Braille pattern', `a${cp(0x2800)}b`, ['U+2800']],
  ['Hangul filler', `a${cp(0x3164)}b`, ['U+3164']],
  ['tag character', `a${cp(0xe0041)}`, ['U+E0041']],
  ['supplementary variation selector', `a${cp(0xe0100)}`, ['U+E0100']],
  ['variation selector after a letter', `a${VS16}`, ['U+FE0F']],
  ['second variation selector', `${HEART}${VS16}${VS16}`, ['U+FE0F']],
  ['variation selector after a digit without a keycap', `1${VS16}2`, ['U+FE0F']],
  ['lone carriage return', `a${cp(0xd)}b`, ['U+000D']],
  ['repeats in order', `${cp(0x200b)}a${cp(0xad)}${cp(0x200b)}`, ['U+200B', 'U+00AD', 'U+200B']],
];

const plain: Array<[string, string]> = [
  ['empty text', ''],
  ['accented letters', 'áčďžô'],
  ['ordinary spaces', ' a  b '],
  ['no-break space', `10${cp(0xa0)}km`],
  ['Braille letters', cp(0x2801)],
  ['line feed and tab', `a${cp(0xa)}${cp(0x9)}b`],
  ['CR LF', `a${cp(0xd)}${cp(0xa)}b`],
  ['emoji', cp(0x1f600)],
  ['emoji presentation', `${HEART}${VS16}`],
  ['text presentation', `${HEART}${VS15}`],
  ['skin tone', `${cp(0x1f44d)}${cp(0x1f3fd)}`],
  ['joined family', [0x1f468, 0x1f469, 0x1f467].map((c) => cp(c)).join(ZWJ)],
  ['joiner after a skin tone', `${cp(0x1f469)}${cp(0x1f3fd)}${ZWJ}${cp(0x1f4bb)}`],
  ['joiner after a variation selector', `${cp(0x1f3f3)}${VS16}${ZWJ}${cp(0x1f308)}`],
  ['keycap', `1${VS16}${KEYCAP} #${VS16}${KEYCAP} *${VS16}${KEYCAP}`],
];

describe('splitHidden', () => {
  it.each(marked)('marks the %s', (_name, text, codes) => {
    expect(hiddenCharacters(text)).toEqual(codes);
    expect(exact(text)).toBe(text);
  });

  it.each(plain)('leaves %s unmarked', (_name, text) => {
    expect(hiddenCharacters(text)).toEqual([]);
    expect(exact(text)).toBe(text);
  });

  it('marks every space separator but the ordinary and the no-break space', () => {
    const spaces = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter((c) => /\p{Zs}/u.test(c));
    expect(spaces.filter((c) => hiddenCharacters(c).length === 0)).toEqual([cp(0x20), cp(0xa0)]);
    expect(spaces.length).toBeGreaterThan(10);
  });

  it('gives each hidden character a part of its own', () => {
    const zwsp = cp(0x200b);
    expect(splitHidden(`ab${zwsp}${zwsp}c`)).toEqual([
      { text: 'ab', hidden: null },
      { text: zwsp, hidden: 'U+200B' },
      { text: zwsp, hidden: 'U+200B' },
      { text: 'c', hidden: null },
    ]);
  });
});
