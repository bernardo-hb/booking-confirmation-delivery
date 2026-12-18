import { computeBackoffDelayMs } from './backoff';

describe('computeBackoffDelayMs', () => {
  it('uses exponential base with equal jitter and floors the result', () => {
    expect(computeBackoffDelayMs(1, 500, 30000, () => 0)).toBe(250);
    expect(computeBackoffDelayMs(1, 500, 30000, () => 1)).toBe(500);
    expect(computeBackoffDelayMs(1, 500, 30000, () => 0.5)).toBe(375);
    expect(computeBackoffDelayMs(2, 500, 30000, () => 0)).toBe(500);
    expect(computeBackoffDelayMs(3, 500, 30000, () => 0)).toBe(1000);
  });

  it('caps the exponential base at maxMs', () => {
    expect(computeBackoffDelayMs(10, 500, 30000, () => 0)).toBe(15000);
    expect(computeBackoffDelayMs(10, 500, 30000, () => 1)).toBe(30000);
    expect(
      computeBackoffDelayMs(10, 500, 30000, () => 0.999),
    ).toBeLessThanOrEqual(30000);
  });

  it('treats non-positive attempts as the first attempt and stays in [base/2, base]', () => {
    expect(computeBackoffDelayMs(0, 100, 1000, () => 0)).toBe(50);
    expect(computeBackoffDelayMs(-5, 100, 1000, () => 1)).toBe(100);

    for (let attempt = 1; attempt <= 12; attempt += 1) {
      const base = Math.min(1000, 100 * 2 ** (attempt - 1));
      for (const random of [0, 0.25, 0.5, 0.75, 0.999999]) {
        const delay = computeBackoffDelayMs(attempt, 100, 1000, () => random);
        expect(delay).toBeGreaterThanOrEqual(Math.floor(base / 2));
        expect(delay).toBeLessThanOrEqual(base);
      }
    }
  });

  it('defaults to Math.random when no random source is provided', () => {
    const spy = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      expect(computeBackoffDelayMs(1, 200, 1000)).toBe(100);
    } finally {
      spy.mockRestore();
    }
  });
});
