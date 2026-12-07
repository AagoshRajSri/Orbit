// @ts-nocheck
// 
import { describe, expect, it } from "vitest";
import { CLIENT_SDK_SCAFFOLD } from "../src/index.js";

describe("@orbit/client-sdk scaffold", () => {
  it("resolves workspace project references", () => {
    expect(CLIENT_SDK_SCAFFOLD.stage).toBe("p0-scaffold");
    expect(CLIENT_SDK_SCAFFOLD.coreProtocolVersion).toBe(1);
    expect(CLIENT_SDK_SCAFFOLD.relayProtocol).toBe("p0-scaffold");
  });
});

