import { describe, expect, it } from 'vitest';
import { findRef, playbookSlugProblem, refOf, refQuery, slugRef, splitRefs } from '../src/refs.js';

const ID = 'd86d86e7-1234-4000-8000-000000000000';

describe('refOf', () => {
  it('is tabula: and the first 8 characters of the id, lowercase', () => {
    expect(refOf(ID)).toBe('tabula:d86d86e7');
    expect(refOf(ID.toUpperCase())).toBe('tabula:d86d86e7');
  });
});

describe('refQuery', () => {
  it('normalizes a query that is a whole reference', () => {
    expect(refQuery('tabula:d86d86e7')).toBe('tabula:d86d86e7');
    expect(refQuery('TABULA:D86D86E7')).toBe('tabula:d86d86e7');
    expect(refQuery('  tabula: d86d86e7 ')).toBe('tabula:d86d86e7');
    expect(refQuery('tabula:d86d')).toBe('tabula:d86d');
    expect(refQuery(`tabula:${ID}`)).toBe(`tabula:${ID}`);
  });

  it('accepts what a reference picks up when it is copied out of a chat', () => {
    expect(refQuery('`tabula:d86d86e7`')).toBe('tabula:d86d86e7');
    expect(refQuery('"tabula:d86d86e7".')).toBe('tabula:d86d86e7');
    expect(refQuery('“tabula:d86d86e7”,')).toBe('tabula:d86d86e7');
  });

  it('strips the Markdown a chat wraps a reference in', () => {
    for (const q of ['(tabula:d86d86e7)', '[tabula:d86d86e7]', '<tabula:d86d86e7>', '**tabula:d86d86e7**', '_tabula:d86d86e7_', '*`tabula:d86d86e7`*', '(tabula:d86d86e7).', '**`TABULA:D86D86E7`**,']) {
      expect(refQuery(q), q).toBe('tabula:d86d86e7');
    }
    expect(refQuery('(tabula:d86d)')).toBe('tabula:d86d');
    expect(refQuery(`<tabula:${ID.replace(/-/g, '')}>`)).toBe(`tabula:${ID.replace(/-/g, '')}`);
    expect(refQuery(`(tabula:${ID.replace(/-/g, '')}0)`)).toBeNull();
  });

  it('is null for anything that is not only a reference', () => {
    for (const q of ['', 'd86d86e7', '#d86d', 'tabula:', 'tabula:abc', 'tabula:----', 'tabula:xyz12345', 'see tabula:d86d86e7', 'tabula:d86d86e7 and more', '[tabula:d86d86e7](https://example.com)', '(tabula:)', 'tabula:d86d86e7)x']) {
      expect(refQuery(q), q).toBeNull();
    }
  });
});

describe('splitRefs', () => {
  const R = (ref: string) => ({ ref });

  it('finds a reference in a sentence and lowercases it', () => {
    expect(splitRefs('see tabula:d86d86e7 now')).toEqual(['see ', R('tabula:d86d86e7'), ' now']);
    expect(splitRefs('TABULA:D86D86E7')).toEqual([R('tabula:d86d86e7')]);
  });

  it('allows punctuation around it', () => {
    expect(splitRefs('(tabula:d86d86e7).')).toEqual(['(', R('tabula:d86d86e7'), ').']);
    expect(splitRefs('tabula:d86d86e7, tabula:00000000')).toEqual([R('tabula:d86d86e7'), ', ', R('tabula:00000000')]);
  });

  it('ignores a reference glued to a word on the left', () => {
    expect(splitRefs('xtabula:12345678')).toEqual(['xtabula:12345678']);
    expect(splitRefs('_tabula:12345678')).toEqual(['_tabula:12345678']);
  });

  it('ignores more hex or word characters after it (a full uuid is not a short reference)', () => {
    expect(splitRefs('tabula:123456789')).toEqual(['tabula:123456789']);
    expect(splitRefs('tabula:12345678abc')).toEqual(['tabula:12345678abc']);
    expect(splitRefs(`tabula:${ID}`)).toEqual([`tabula:${ID}`]);
  });

  it('ignores too short or non-hex ids', () => {
    expect(splitRefs('tabula:d86d')).toEqual(['tabula:d86d']);
    expect(splitRefs('tabula:ghijklmn')).toEqual(['tabula:ghijklmn']);
  });

  it('returns plain text as one piece and nothing for empty text', () => {
    expect(splitRefs('no refs here')).toEqual(['no refs here']);
    expect(splitRefs('')).toEqual([]);
  });

  it('can be called repeatedly (no shared regex state)', () => {
    expect(splitRefs('tabula:d86d86e7')).toEqual(splitRefs('tabula:d86d86e7'));
  });
});

describe('findRef', () => {
  it('gives the index and length of the first reference', () => {
    expect(findRef('ab tabula:D86D86E7 cd')).toEqual({ index: 3, length: 15, ref: 'tabula:d86d86e7' });
    expect(findRef('nothing')).toBeNull();
  });
});

describe('playbookSlugProblem', () => {
  it('accepts lowercase words joined by single dashes, 2 to 40 characters, with a letter from g to z', () => {
    for (const s of ['reviewprompt', 'move-project', 'vault', 'go', 'x1', `${'z'.repeat(39)}a`, '2fa-tools', 'abcdefg1']) {
      expect(playbookSlugProblem(s), s).toBeNull();
    }
  });
  it('refuses wrong lengths, characters and dashes', () => {
    for (const s of ['', 'g', 'g'.repeat(41)]) expect(playbookSlugProblem(s), s).toMatch(/2 to 40 characters/);
    for (const s of ['Move', 'move_project', 'move project', '-go', 'go-', 'go--on', 'žaba']) {
      expect(playbookSlugProblem(s), s).toMatch(/lowercase letters a-z, digits and single dashes/);
    }
  });
  it('refuses what reads as a record id', () => {
    for (const s of ['cafebabe-tools', '12345678go', 'deadbeef']) expect(playbookSlugProblem(s), s).toMatch(/must not start with 8 hex characters/);
    for (const s of ['cafe', '1234', 'abc-def']) expect(playbookSlugProblem(s), s).toMatch(/letter from g to z/);
  });
});

describe('slugRef', () => {
  it('reads tabula: and a slug in any case, with spaces after the prefix and what a chat wraps it in', () => {
    for (const q of ['tabula:move-project', 'TABULA:Move-Project', ' tabula: move-project ', '`tabula:move-project`', '**tabula:move-project**.', '(tabula:move-project),', '“tabula:move-project”']) {
      expect(slugRef(q), q).toBe('move-project');
    }
  });
  it('is null for references by id, invalid slugs and anything else', () => {
    for (const q of ['tabula:d86d86e7', 'tabula:cafe', 'tabula:cafebabe-tools', 'tabula:g', 'tabula:move_project', 'move-project', 'see tabula:move-project', 'tabula:', '#move', '[tabula:vault](https://example.com)']) {
      expect(slugRef(q), q).toBeNull();
    }
  });
});

describe('references in text never catch a slug', () => {
  it('leaves every valid slug as plain text', () => {
    for (const slug of ['reviewprompt', 'move-project', 'vault', 'cafe123-x', 'abcdef0-go', 'abcdefg1']) {
      const text = `see tabula:${slug} now`;
      expect(playbookSlugProblem(slug), slug).toBeNull();
      expect(findRef(text), slug).toBeNull();
      expect(splitRefs(text), slug).toEqual([text]);
      expect(refQuery(`tabula:${slug}`), slug).toBeNull();
    }
  });
});
