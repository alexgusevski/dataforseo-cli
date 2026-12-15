import { execFile } from "child_process";
import type { LedgerEntry } from "./ledger";

type Message =
  | { action: "reserve"; caller: string; endpoint: string; estimate: number; cap: number }
  | { action: "settle"; id: string; cost: number }
  | { action: "read" };

export class RemoteSpendLimitError extends Error {}

export function remoteLedger(ssh: string, message: { action: "read" }): Promise<{ entries: LedgerEntry[] }>;
export function remoteLedger(ssh: string, message: { action: "reserve" } & Message): Promise<{ id: string }>;
export function remoteLedger(ssh: string, message: { action: "settle" } & Message): Promise<unknown>;
export async function remoteLedger(ssh: string, message: Message): Promise<unknown> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/.test(ssh)) {
    throw new Error("DATAFORSEO_LEDGER_SSH must be an SSH host alias or user@host");
  }
  const command = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", ssh, "python3", "~/.local/lib/dfs_guard.py"];
  return new Promise((resolve, reject) => {
    const child = execFile("ssh", command, { timeout: 40_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (stderr) process.stderr.write(stderr);
      if (error) {
        reject(new Error(`DataForSEO shared ledger SSH failed: ${error.code ?? error.signal}`));
        return;
      }
      try {
        const reply = JSON.parse(stdout);
        if (reply.limit) throw new RemoteSpendLimitError(reply.message);
        if ("error" in reply) throw new Error(reply.error);
        if (message.action === "reserve" && (typeof reply.id !== "string" || !reply.id)) {
          throw new Error("DataForSEO shared ledger did not return a reservation");
        }
        resolve(reply);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin!.on("error", (error: NodeJS.ErrnoException) => {
      // The exit callback reports connection failures when SSH closes stdin early.
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin!.end(JSON.stringify(message));
  });
}
