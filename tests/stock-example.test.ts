import { describe, expect, it } from "vitest";
import { after, before, inputs } from "../src/core/stock-example.ts";

describe("interactive review", () => {
  it("preserves zero while leaving the other three expected outputs alone", () => {
    expect(inputs.slice(0, 4).map(before)).toEqual([7, "unknown", "unknown", "unknown"]);
    expect(inputs.slice(0, 4).map(after)).toEqual([7, 0, "unknown", "unknown"]);
  });
  it("exposes the additional case for Counsel to challenge", () => {
    expect(inputs[4]).toBe("");
    expect(before(inputs[4])).toBe("unknown");
    expect(after(inputs[4])).toBe("");
  });
});
