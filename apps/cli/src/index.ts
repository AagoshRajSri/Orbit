import { PROTOCOL_VERSION } from "@orbit/core";
import { CLIENT_SDK_SCAFFOLD } from "@orbit/client-sdk";

/**
 * @orbit/cli — Scriptable end-to-end test & load-generator client scaffold.
 * Implementation begins in Phase P4.
 */
export const CLI_APP_SCAFFOLD = {
  stage: "p0-scaffold",
  coreProtocolVersion: PROTOCOL_VERSION,
  clientSdk: CLIENT_SDK_SCAFFOLD.stage,
} as const;

