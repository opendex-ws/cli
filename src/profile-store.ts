import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { homeDir, type ConfigFlags } from "./config.ts";
import type { CliConfig } from "./core/types.ts";

export interface ProfileEntry {
  baseUrl?: string;
  wsUrl?: string;
  token?: string;
  apiKey?: string;
}

export interface ConfigFile {
  version?: number;
  defaultProfile?: string;
  baseUrl?: string;
  wsUrl?: string;
  profiles?: Record<string, ProfileEntry>;
}

interface CredentialsFile {
  version?: number;
  profiles?: Record<string, { token?: string; apiKey?: string }>;
}

export function configPath(home = homeDir()): string {
  return resolve(home, "config.json");
}

export function credentialsPath(home = homeDir()): string {
  return resolve(home, "credentials.json");
}

export function readConfigFile(home = homeDir()): ConfigFile {
  const path = configPath(home);
  if (!existsSync(path)) return { version: 1, profiles: {} };
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ConfigFile;
  } catch {
    return { version: 1, profiles: {} };
  }
}

export function writeConfigFile(config: ConfigFile, home = homeDir()): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = configPath(home);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: 1, ...config }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export function readStoredCredentials(home = homeDir(), profile = "default"): { token?: string; apiKey?: string } {
  const path = credentialsPath(home);
  if (!existsSync(path)) return {};
  try {
    const file = JSON.parse(readFileSync(path, "utf8")) as CredentialsFile;
    return file.profiles?.[profile] ?? {};
  } catch {
    return {};
  }
}

export function writeStoredCredentials(
  home: string,
  profile: string,
  update: { token?: string | null; apiKey?: string | null }
): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = credentialsPath(home);
  let file: CredentialsFile = { version: 1, profiles: {} };
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, "utf8")) as CredentialsFile;
    } catch {
      file = { version: 1, profiles: {} };
    }
  }
  file.version = 1;
  file.profiles ??= {};
  const current = file.profiles[profile] ?? {};
  if (update.token === null) delete current.token;
  else if (update.token !== undefined) current.token = update.token;
  if (update.apiKey === null) delete current.apiKey;
  else if (update.apiKey !== undefined) current.apiKey = update.apiKey;
  file.profiles[profile] = current;
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export function decodeJwt(token: string | undefined): { userId?: string; expiresAt?: string; expired?: boolean; exp?: number } {
  if (!token) return {};
  const parts = token.split(".");
  if (parts.length < 2) return {};
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as {
      sub?: string;
      userId?: string;
      exp?: number;
    };
    return {
      userId: payload.sub ?? payload.userId,
      ...(payload.exp ? { expiresAt: new Date(payload.exp * 1000).toISOString(), expired: payload.exp * 1000 <= Date.now(), exp: payload.exp } : {})
    };
  } catch {
    return {};
  }
}

export async function ensureFreshToken(config: CliConfig): Promise<void> {
  if (!config.token) return;
  const jwt = decodeJwt(config.token);
  if (!jwt.exp || jwt.exp * 1000 > Date.now() + 120_000) return;
  try {
    const response = await fetch(`${config.baseUrl.replace(/\/$/, "")}/v2/auth/refresh`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(config.apiKey ? { "X-API-Key": config.apiKey } : {})
      }
    });
    if (!response.ok) return;
    const body = await response.json() as { token?: unknown };
    if (typeof body.token !== "string" || !body.token) return;
    config.token = body.token;
    writeStoredCredentials(config.home, config.profile, { token: body.token });
  } catch {
    // Keep the existing token; the command will surface the API error.
  }
}

export function profileSuffix(profile: string): string {
  return profile === "default" ? "" : `.${profile.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

export function profileFromFlags(flags: ConfigFlags, env: NodeJS.ProcessEnv = process.env): string {
  return flags.profile ?? env.OPENDEX_PROFILE ?? "default";
}

export function defaultProfileName(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENDEX_PROFILE ?? readConfigFile(homeDir(env)).defaultProfile ?? "default";
}
