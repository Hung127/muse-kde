import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureToken } from "../daemon/policy.js";
import {
  checkDaemonHealth,
  museConfigDir,
  museStateDir,
} from "../shared/daemon-client.js";
import { startMcpServer, type McpServerHandle } from "./server.js";

export interface QuickTunnelState {
  url: string;
  pid: number;
  startedAt: string;
  readOnly: boolean;
  port: number;
}

const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

export function parseQuickTunnelUrl(text: string): string | null {
  const match = URL_RE.exec(text);
  return match ? match[0] : null;
}

/** Secure default: read-only unless writes are explicitly opted into. */
export function resolveReadOnly(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (argv.includes("--allow-writes")) return false;
  if (env.MUSE_MCP_READ_ONLY === "0") return false;
  return true;
}

/** Never print the token value off-TTY (systemd journal would persist it). */
export function formatTokenInstruction(token: string, tokenPath: string, isTTY: boolean): string {
  if (isTTY) {
    return `  MCP token (paste into Muse's secure credential prompt, NOT into chat): ${token}`;
  }
  return `  MCP token: read ${tokenPath} (mode 0600) and paste it into Muse's secure credential prompt, NOT into chat`;
}

function statePath(): string {
  return path.join(museStateDir(), "quick-tunnel.json");
}

function writeState(state: QuickTunnelState): void {
  fs.mkdirSync(museStateDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(statePath(), `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function removeStateIfMatches(pid: number): void {
  try {
    const state = JSON.parse(fs.readFileSync(statePath(), "utf8")) as QuickTunnelState;
    if (state.pid === pid) fs.unlinkSync(statePath());
  } catch {
    // No state file (or unreadable): nothing to clean up.
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (!(await waitForExit(child, 3000))) {
    child.kill("SIGKILL");
    await waitForExit(child, 3000);
  }
}

async function main(): Promise<void> {
  const configDir = museConfigDir();
  const tokenPath = path.join(configDir, "mcp-token");
  const mcpToken = ensureToken(tokenPath, configDir);
  const readOnly = resolveReadOnly();
  const envPort = Number(process.env.MUSE_MCP_PORT ?? 8766);
  const port = Number.isFinite(envPort) ? envPort : 8766;

  const health = await checkDaemonHealth(2000);
  if (!health.online) {
    console.error("muse-daemon unreachable; start it with: systemctl --user start muse-daemon");
    process.exit(1);
  }

  const adapter: McpServerHandle = await startMcpServer({ port, mcpToken, readOnly });
  console.log(`[muse-mcp] adapter listening on ${adapter.url} (loopback only, readOnly=${readOnly})`);

  const bin = process.env.CLOUDFLARED_BIN ?? "cloudflared";
  const child = spawn(bin, ["tunnel", "--url", `http://127.0.0.1:${adapter.port}`, "--no-autoupdate"], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let shuttingDown = false;
  let cleanupPromise: Promise<never> | null = null;

  // Single-flight: signal handler, child-exit handler, and error paths race here.
  const cleanup = (exitCode: number): Promise<never> => {
    if (!cleanupPromise) {
      cleanupPromise = (async (): Promise<never> => {
        shuttingDown = true;
        await terminateChild(child);
        if (child.pid) removeStateIfMatches(child.pid);
        await adapter.close();
        process.exit(exitCode);
      })();
    }
    return cleanupPromise;
  };

  process.on("SIGINT", () => void cleanup(0));
  process.on("SIGTERM", () => void cleanup(0));

  child.once("error", (error) => {
    console.error(`[muse-mcp] failed to start cloudflared (${bin}): ${error.message}`);
    void cleanup(1);
  });

  child.once("exit", (code, signal) => {
    if (!shuttingDown) {
      console.error(`[muse-mcp] cloudflared exited unexpectedly (code=${code}, signal=${signal})`);
      void cleanup(1);
    }
  });

  const publicBase = await new Promise<string>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(new Error("timed out waiting for cloudflared to print a trycloudflare URL"));
    }, 30_000);
    let found = false;
    const onData = (chunk: Buffer) => {
      if (found) {
        // Post-ready: forward diagnostics instead of buffering forever.
        process.stderr.write(chunk);
        return;
      }
      buffer = (buffer + chunk.toString("utf8")).slice(-8192);
      const url = parseQuickTunnelUrl(buffer);
      if (url) {
        found = true;
        clearTimeout(timer);
        resolve(url);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("cloudflared exited before printing a trycloudflare URL"));
    });
  }).catch(async (error: unknown) => {
    console.error(`[muse-mcp] ${error instanceof Error ? error.message : String(error)}`);
    await cleanup(1);
    throw error; // unreachable: cleanup exits
  });

  const publicUrl = `${publicBase}/mcp`;
  try {
    if (child.pid) {
      writeState({
        url: publicUrl,
        pid: child.pid,
        startedAt: new Date().toISOString(),
        readOnly,
        port: adapter.port,
      });
    }
  } catch (error) {
    console.error(`[muse-mcp] failed to write tunnel state: ${error instanceof Error ? error.message : String(error)}`);
    await cleanup(1);
  }

  console.log("\n[muse-mcp] Quick Tunnel ready:");
  console.log(`  MCP URL: ${publicUrl}`);
  console.log(formatTokenInstruction(mcpToken, tokenPath, process.stdout.isTTY === true));
  console.log("\nPaste this prompt into a muse.ai chat to create the connector:\n");
  console.log(
    `Create a custom connector named "Muse Fedora PC". It is a remote MCP server: transport Streamable HTTP, URL ${publicUrl}. Authenticate with a bearer token: ask me for it through your secure credential prompt, never ask me to paste it into chat. Once connected, list the tools and run health. Do not take any write or input action yet.`,
  );
  console.log("\n[muse-mcp] Leave this running. The URL changes on every restart. Ctrl+C stops the tunnel and adapter.");
}

// CJS output (same main-guard pattern as src/daemon/index.ts).
if (require.main === module) {
  main().catch((error: unknown) => {
    console.error("[muse-mcp] failed to start:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
