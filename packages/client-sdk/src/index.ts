import { CORE_SCAFFOLD_STAGE } from "@orbit/core";
import { RELAY_PROTOCOL_SCAFFOLD_STAGE } from "@orbit/relay-protocol";

/**
 * @orbit/client-sdk — Session/contact/storage/relay client SDK scaffold.
 * Implementation begins in Phase P4.
 */
export const CLIENT_SDK_SCAFFOLD = {
  stage: "p0-scaffold",
  core: CORE_SCAFFOLD_STAGE,
  relayProtocol: RELAY_PROTOCOL_SCAFFOLD_STAGE,
} as const;

