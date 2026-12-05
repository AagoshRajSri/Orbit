import { RELAY_PROTOCOL_SCAFFOLD_STAGE } from "@orbit/relay-protocol";

/**
 * @orbit/relay — Blind RAM-only relay + minimal key directory scaffold.
 * Implementation begins in Phase P3 after benchmarks.
 */
export const RELAY_APP_SCAFFOLD = {
  stage: "p0-scaffold",
  relayProtocol: RELAY_PROTOCOL_SCAFFOLD_STAGE,
} as const;

