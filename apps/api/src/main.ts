import { lookup } from "node:dns/promises";

import { parseAppConfig } from "@simplewatch/config";

import { buildApp } from "./app.js";

const config = parseAppConfig(process.env);
let caddyAddress: string | undefined;
async function refreshProxy(): Promise<void> {
  try {
    const { address } = await lookup("caddy", { family: 4 });
    caddyAddress = address;
  } catch {
    // Fail closed during proxy recreation; never trust an arbitrary caller.
    caddyAddress = undefined;
  }
}
if (process.env.NODE_ENV === "production") {
  await refreshProxy();
  setInterval(() => void refreshProxy(), 30_000).unref();
}
const { app } = await buildApp({
  trustedProxy: () => caddyAddress,
  databasePath: config.databasePath,
  publicOrigin: config.publicOrigin,
  mediaRoot: config.mediaRoot,
  uploadRoot: config.uploadRoot,
  inboxRoot: config.inboxRoot,
  subtitleRoot: config.subtitleRoot,
  trashRoot: config.trashRoot,
  tusEndpoint: config.tusEndpoint,
  contentSigningSecret: config.contentSigningSecret,
  internalHookToken: config.internalHookToken,
  mediaJwtSecret: config.mediaJwtSecret,
  obsCredentialEncryptionKey: config.obsCredentialEncryptionKey,
  mediaOrigin: config.mediaOrigin,
  livekitApiKey: config.livekitApiKey,
  livekitApiSecret: config.livekitApiSecret,
  livekitUrl: config.livekitUrl,
  livekitInternalUrl:
    process.env.LIVEKIT_INTERNAL_URL ??
    (process.env.NODE_ENV === "production"
      ? "http://livekit:7880"
      : "http://127.0.0.1:7880"),
  mediamtxControlUrl: config.mediamtxControlUrl,
  logger: true,
  passwordPepper: config.passwordPepper,
});

const shutdown = async () => {
  await app.close();
  process.exit(0);
};

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

await app.listen({ host: config.host, port: config.port });
