// @ts-nocheck
// 
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, SUITE_ID } from "../src/index.js";

describe("@orbit/core module baseline", () => {
  it("exports protocol version and suite id", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(SUITE_ID).toBe(1);
  });
});

