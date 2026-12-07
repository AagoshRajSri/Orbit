// @ts-nocheck
// 
import { describe, expect, it } from "vitest";
import { RELAY_PROTOCOL_SCAFFOLD_STAGE } from "../src/index.js";

describe("@orbit/relay-protocol scaffold", () => {
  it("exports P0 scaffold marker", () => {
    expect(RELAY_PROTOCOL_SCAFFOLD_STAGE).toBe("p0-scaffold");
  });
});

