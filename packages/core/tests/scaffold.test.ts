import { describe, expect, it } from "vitest";
import { CORE_SCAFFOLD_STAGE } from "../src/index.js";

describe("@orbit/core scaffold", () => {
  it("exports P0 scaffold marker", () => {
    expect(CORE_SCAFFOLD_STAGE).toBe("p0-scaffold");
  });
});

