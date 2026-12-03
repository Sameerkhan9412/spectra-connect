import { describe, expect, it } from 'vitest';
import { CONTRAST_PAIRS, contrastRatio, themeCss, tokens } from './tokens';

describe('theme tokens (CR-006, WCAG 2.2 AA)', () => {
  it('computes known contrast ratios correctly', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 1);
    expect(contrastRatio('#FFFFFF', '#FFFFFF')).toBeCloseTo(1, 5);
  });

  for (const mode of ['light', 'dark'] as const) {
    it(`meets every required contrast pair in ${mode} mode`, () => {
      const failures = CONTRAST_PAIRS.map(({ fg, bg, min }) => ({
        pair: `${fg} on ${bg}`,
        ratio: Number(contrastRatio(tokens[mode][fg], tokens[mode][bg]).toFixed(2)),
        min,
      })).filter((r) => r.ratio < r.min);
      expect(failures).toEqual([]);
    });
  }

  it('defines the same token names in both modes', () => {
    expect(Object.keys(tokens.dark).sort()).toEqual(Object.keys(tokens.light).sort());
  });

  it('emits CSS variables for both modes', () => {
    const css = themeCss();
    expect(css).toContain('--brand:#0E6B55;');
    expect(css).toContain('@media (prefers-color-scheme: dark)');
  });
});
