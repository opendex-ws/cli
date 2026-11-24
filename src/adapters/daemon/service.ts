import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { CommandError } from "../../core/errors.ts";

export interface ServiceOptions {
  execPath?: string;
  entry?: string;
  socketPath: string;
  stateDir?: string;
  profile?: string;
  dryRun?: boolean;
  print?: boolean;
  force?: boolean;
}

export interface ServicePlan {
  platform: "darwin" | "linux";
  path: string;
  content: string;
  install: Array<{ command: string; args: string[] }>;
  uninstall: Array<{ command: string; args: string[] }>;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function createServicePlan(options: ServiceOptions): ServicePlan {
  const entry = options.entry ?? process.argv[1];
  if (!entry) throw new CommandError({ code: "USAGE", message: "Cannot determine the opendex entry point" });
  if (entry.endsWith(".ts") && !options.print && !options.dryRun) {
    throw new CommandError({ code: "USAGE", message: "Build the CLI first (npm run build) or pass --exec-path/--entry for a production entry point" });
  }
  const execPath = options.execPath ?? process.execPath;
  const args = [entry, "daemon", "run", "--foreground", "--socket", options.socketPath];
  if (options.stateDir) args.push("--state-dir", options.stateDir);
  if (options.profile) args.push("--profile", options.profile);
  const home = homedir();

  if (process.platform === "darwin") {
    const path = resolve(home, "Library", "LaunchAgents", "ws.opendex.daemon.plist");
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>ws.opendex.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(execPath)}</string>
${args.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${xmlEscape(resolve(home, "Library", "Logs", "opendex", "daemon.log"))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(resolve(home, "Library", "Logs", "opendex", "daemon.err.log"))}</string>
</dict>
</plist>
`;
    return {
      platform: "darwin",
      path,
      content,
      install: [
        { command: "launchctl", args: ["bootstrap", `gui/${process.getuid?.() ?? 501}`, path] }
      ],
      uninstall: [
        { command: "launchctl", args: ["bootout", `gui/${process.getuid?.() ?? 501}`, path] }
      ]
    };
  }

  if (process.platform === "linux") {
    const path = resolve(home, ".config", "systemd", "user", "opendex.service");
    const content = `[Unit]
Description=OpenDEX realtime daemon
After=network-online.target

[Service]
Type=simple
ExecStart=${[execPath, ...args].map((value) => (value.includes(" ") ? `"${value}"` : value)).join(" ")}
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
`;
    return {
      platform: "linux",
      path,
      content,
      install: [
        { command: "systemctl", args: ["--user", "daemon-reload"] },
        { command: "systemctl", args: ["--user", "enable", "--now", "opendex.service"] }
      ],
      uninstall: [
        { command: "systemctl", args: ["--user", "disable", "--now", "opendex.service"] }
      ]
    };
  }

  throw new CommandError({ code: "USAGE", message: `Service installation is not supported on ${process.platform}` });
}

export function installService(options: ServiceOptions): ServicePlan {
  const plan = createServicePlan(options);
  if (options.print || options.dryRun) return plan;
  if (existsSync(plan.path) && !options.force) {
    throw new CommandError({ code: "CONFLICT", message: `${plan.path} already exists; pass --force` });
  }
  mkdirSync(dirname(plan.path), { recursive: true, mode: 0o700 });
  if (plan.platform === "darwin") mkdirSync(resolve(homedir(), "Library", "Logs", "opendex"), { recursive: true, mode: 0o700 });
  writeFileSync(plan.path, plan.content, { mode: 0o644 });
  if (!options.dryRun) {
    for (const step of plan.install) {
      const result = spawnSync(step.command, step.args, { stdio: "inherit" });
      if (result.status !== 0) {
        throw new CommandError({ code: "INTERNAL", message: `${step.command} exited ${result.status}` });
      }
    }
  }
  return plan;
}

export function uninstallService(options: ServiceOptions): ServicePlan {
  const plan = createServicePlan(options);
  if (!options.dryRun) {
    for (const step of plan.uninstall) spawnSync(step.command, step.args, { stdio: "inherit" });
    if (existsSync(plan.path)) unlinkSync(plan.path);
  }
  return plan;
}
