import { PROTOCOL_VERSION } from "@orbit/core";
import { CLIENT_SDK_SCAFFOLD } from "@orbit/client-sdk";

/**
 * @orbit/web — Browser client scaffold (DOM/Vite UI added in Phase P5).
 */
export const WEB_APP_SCAFFOLD = {
  stage: "p0-scaffold",
  coreProtocolVersion: PROTOCOL_VERSION,
  clientSdk: CLIENT_SDK_SCAFFOLD.stage,
} as const;

