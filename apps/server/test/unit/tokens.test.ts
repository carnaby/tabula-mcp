import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../../src/domain/tokens.js';

describe('tokens', () => {
  it('estimates chars / 4 rounded up', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcde')).toBe(2);
  });
});
