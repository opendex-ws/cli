import { resolve } from "node:path";
import { DaemonServer } from "./server.ts";
import { loadConfig } from "../../config.ts";
import { createSdk, SdkEventSource } from "../sdk/sdk-client.ts";
import { ensureFreshToken, profileSuffix } from "../../profile-store.ts";

export interface RunDaemonOptions {
  socketPath?: string;
  stateDir?: string;
  profile?: string;
}

export async function runDaemon(options: RunDaemonOptions = {}): Promise<DaemonServer> {
  const config = loadConfig({ profile: options.profile });
  await ensureFreshToken(config);
  const suffix = profileSuffix(config.profile);
  const socketPath = options.socketPath ?? process.env.OPENDEX_DAEMON_SOCKET ?? resolve(config.home, "run", `daemon${suffix}.sock`);
  const stateDir = options.stateDir ?? resolve(config.home, `state${suffix}`);
  const sdk = createSdk(config);
  const server = new DaemonServer({
    socketPath,
    stateDir,
    events: new SdkEventSource(sdk, config)
  });
  await server.start();

  const shutdown = async (): Promise<void> => {
    await server.stop().catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGTERM", () => { void shutdown(); });
  process.once("SIGINT", () => { void shutdown(); });

  const refresh = setInterval(async () => {
    const before = config.token;
    await ensureFreshToken(config);
    if (config.token !== before) await server.reload().catch(() => undefined);
  }, 30_000);
  refresh.unref?.();
  process.stderr.write(`${JSON.stringify({ level: "info", msg: "opendex daemon listening", socket: socketPath, stateDir })}\n`);
  return server;
}
