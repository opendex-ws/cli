import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { CliConfig } from "./core/types.ts";
import { CommandError } from "./core/errors.ts";

export interface ConfigFlags {
  profile?: string;
  baseUrl?: string;
  wsUrl?: string;
  bearer?: string;
  apiKey?: string;
}

interface FileConfig {
  version?: number;
  defaultProfile?: string;
  baseUrl?: string;
  wsUrl?: string;
  profiles?: Record<string, {
    baseUrl?: string;
    wsUrl?: string;
    token?: string;
    apiKey?: string;
  }>;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENDEX_HOME && env.OPENDEX_HOME.length > 0
    ? resolve(env.OPENDEX_HOME)
    : resolve(homedir(), ".opendex");
}

export function deriveWsUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (!url.pathname.endsWith("/v2/ws")) {
      url.pathname = `${url.pathname.replace(/\/$/, "")}/v2/ws`;
    }
    return url.toString();
  } catch {
    throw new CommandError({
      code: "USAGE",
      message: `Invalid base URL: ${baseUrl}`
    });
  }
}

export function loadConfig(
  flags: ConfigFlags = {},
  env: NodeJS.ProcessEnv = process.env
): CliConfig {
  const home = homeDir(env);
  const configPath = env.OPENDEX_CONFIG && env.OPENDEX_CONFIG.length > 0
    ? resolve(env.OPENDEX_CONFIG)
    : resolve(home, "config.json");
  const credentialsPath = resolve(home, "credentials.json");
  const file = (existsSync(configPath) ? readJson(configPath) : undefined) as FileConfig | undefined;
  const credentials = (existsSync(credentialsPath) ? readJson(credentialsPath) : undefined) as {
    profiles?: Record<string, { token?: string; apiKey?: string }>;
  } | undefined;

  const profile = flags.profile ?? env.OPENDEX_PROFILE ?? file?.defaultProfile ?? "default";
  const profileConfig = file?.profiles?.[profile] ?? {};
  const profileCredentials = credentials?.profiles?.[profile] ?? {};

  const baseUrl = flags.baseUrl ?? env.OPENDEX_BASE_URL ?? profileConfig.baseUrl ?? file?.baseUrl;
  if (!baseUrl) {
    throw new CommandError({
      code: "USAGE",
      message: "No OpenDex base URL configured. Set OPENDEX_BASE_URL, pass --base-url, or run `opendex config init`."
    });
  }
  const wsUrl = flags.wsUrl ?? env.OPENDEX_WS_URL ?? profileConfig.wsUrl ?? file?.wsUrl ?? deriveWsUrl(baseUrl);
  const token = flags.bearer ?? profileCredentials.token ?? env.OPENDEX_TOKEN ?? profileConfig.token;
  const apiKey = flags.apiKey ?? profileCredentials.apiKey ?? env.OPENDEX_API_KEY ?? profileConfig.apiKey;

  return {
    baseUrl: baseUrl.replace(/\/$/, ""),
    wsUrl,
    token: token || undefined,
    apiKey: apiKey || undefined,
    profile,
    home
  };
}
