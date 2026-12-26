import { describe, expect, it } from "vitest";
import {
  clamp01,
  flowDelay,
  followEnvelope,
  HISTORY_LIMIT,
  phaseSpeed,
  pushLevel,
  ribbonAmplitude,
  sampleLevel,
  type LevelSample,
} from "./voiceMeter";

describe("voice meter", () => {
  it("clamps levels and treats junk as silence", () => {
    expect(clamp01(-1)).toBe(0);
    expect(clamp01(0.42)).toBe(0.42);
    expect(clamp01(2)).toBe(1);
    expect(clamp01(Number.NaN)).toBe(0);
  });

  it("interpolates between readings and clamps outside them", () => {
    const history: LevelSample[] = [
      { at: 0, level: 0 },
      { at: 100, level: 1 },
    ];
    expect(sampleLevel(history, 50)).toBeCloseTo(0.5);
    expect(sampleLevel(history, -20)).toBe(0);
    expect(sampleLevel(history, 200)).toBe(1);
    expect(sampleLevel([], 10)).toBe(0);
  });

  it("keeps the history bounded and replaces out-of-order readings", () => {
    const history: LevelSample[] = [];
    for (let index = 0; index < 5; index += 1) {
      pushLevel(history, index * 10, index / 10);
    }
    expect(history).toHaveLength(5);

    pushLevel(history, 15, 2);
    expect(history).toHaveLength(5);
    expect(history[4].level).toBe(1);

    for (let index = 0; index < HISTORY_LIMIT + 20; index += 1) {
      pushLevel(history, 1000 + index, 0.5);
    }
    expect(history).toHaveLength(HISTORY_LIMIT);
  });

  it("attacks faster than it releases", () => {
    const rise = followEnvelope(0, 1, 0.01);
    const fall = 1 - followEnvelope(1, 0, 0.01);
    expect(rise).toBeGreaterThan(fall);
    expect(rise).toBeLessThanOrEqual(1);
  });

  it("flows later at the edges than in the centre", () => {
    expect(flowDelay(0)).toBeLessThan(flowDelay(0.5));
    expect(flowDelay(0.5)).toBeLessThan(flowDelay(1));
    expect(flowDelay(-1)).toBe(flowDelay(1));
  });

  it("keeps a faint idle ribbon and grows with level", () => {
    expect(ribbonAmplitude(0, 0)).toBeGreaterThan(0);
    expect(ribbonAmplitude(1, 0)).toBeGreaterThan(ribbonAmplitude(0, 0));
    expect(ribbonAmplitude(0.5, 0)).toBeGreaterThan(ribbonAmplitude(0.5, 1));
  });

  it("scrolls faster as the voice gets louder", () => {
    expect(phaseSpeed(1)).toBeGreaterThan(phaseSpeed(0));
  });
});
