import { PROTOCOL_VERSION } from "@orbit/core";
import { RELAY_PROTOCOL_SCAFFOLD_STAGE } from "@orbit/relay-protocol";

export const CLIENT_SDK_SCAFFOLD = {
  stage: "p0-scaffold",
  coreProtocolVersion: PROTOCOL_VERSION,
  relayProtocol: RELAY_PROTOCOL_SCAFFOLD_STAGE,
} as const;

export * from "./storage.js";
export * from "./invites.js";
export * from "./client.js";
export * from "./fileStore.js";
export * from "./httpDirectory.js";
export { OrbitClient, type OrbitClientOptions } from "./nodeClient.js";
export { HttpDirectoryClient, type HttpDirectoryOptions } from "./nodeDirectory.js";
