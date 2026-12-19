import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { budgetSpend, readLedger, spendDay, spendRows, spentOn, spendUnits, SpendEntry, withLedgerLock } from "../src/ledger";

const endpoint = "serp/google/organic/live/advanced";
const rate = [{ cost_type: "per_request", cost: 0.75 }];
const prices = {
  serp: {
    live: { advanced: { priority_normal: rate } },
    task_post: { priority_normal: rate },
  },
  merchant: { google: { sellers: { ad_url: { priority_normal: rate } } } },
};
let dir: string;
let ledger: string;
let preload: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dfs-spend-test-"));
  ledger = path.join(dir, "spend.jsonl");
  preload = path.join(dir, "mock.cjs");
  fs.writeFileSync(preload, `
    require("os").homedir = () => process.env.DFS_TEST_DIR;
    const fs = require("fs");
    const price = ${JSON.stringify(prices)};
    global.fetch = async (url, opts) => {
      if (url.endsWith("/appendix/user_data")) {
        return Response.json({ status_code: 20000, cost: 0, tasks: [{ result: [{ price }] }] });
      }
      if (!url.includes("/serp/google/organic/")) throw new Error("Unexpected URL in test: " + url);
      const requests = process.env.DFS_TEST_DIR + "/requests";
      fs.appendFileSync(requests, opts.method + "\\n");
      if (opts.body?.includes("overlap")) {
        const deadline = Date.now() + 3000;
        while (fs.readFileSync(requests, "utf8") !== "POST\\nPOST\\n") {
          if (Date.now() >= deadline) throw new Error("Mock requests did not overlap");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      await new Promise(resolve => setTimeout(resolve, 150));
      if (opts.body?.includes("lost")) throw new Error("Mock response lost");
      const failed = url.includes("/live/") && opts.body.includes("failed");
      return Response.json({
        status_code: 20000, cost: 0.75,
        tasks: [{ id: "test-task", status_code: failed ? 40501 : 20000, cost: 0.75 }]
      });
    };
  `);
  // Fake credentials: tsx exports are read-only, so stubbing getAuthHeader is not possible.
  fs.mkdirSync(path.join(dir, ".config", "dataforseo-cli"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".config", "dataforseo-cli", "config.json"), JSON.stringify({ login: "test", password: "test" }));
  const cache = path.join(dir, ".cache", "dataforseo-cli");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, "prices.json"), JSON.stringify(prices));
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function node(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const env = { ...process.env, DFS_TEST_DIR: dir, DATAFORSEO_LEDGER: ledger, DATAFORSEO_DAILY_CAP: "5",
      DATAFORSEO_RUN_CAP: undefined, DATAFORSEO_LEDGER_SSH: undefined, DATAFORSEO_CALLER: "test-run", ...extraEnv };
    execFile(process.execPath, ["-r", "tsx/cjs", "-r", preload, ...args],
      { env, timeout: 10_000 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ code: error ? error.code as number : 0, stdout, stderr });
      });
  });
}

const cli = (args: string[], env?: NodeJS.ProcessEnv) => node(["src/index.ts", ...args], env);
const charges = () => readLedger(ledger).filter((row): row is SpendEntry => !("type" in row));
const readAlerts = () => fs.readFileSync(path.join(dir, ".config", "dataforseo-cli", "alerts.log"), "utf8")
  .trim().split("\n").map((line) => JSON.parse(line));

function python(ceiling: string, cost: string, caller: string, hold = false, extraEnv: NodeJS.ProcessEnv = {}) {
  const script = `
import os
import sys
import time
from pathlib import Path
from dfs_guard import SpendLimitError, guarded_call

def send(url):
    root = Path.home()
    (root / "python-request").touch()
    if os.environ.get("DFS_HOLD") == "true":
        deadline = time.monotonic() + 8
        while not (root / "release-python").exists():
            if time.monotonic() >= deadline:
                raise RuntimeError("Mock was not released")
            time.sleep(0.02)
    return {"cost": float(sys.argv[2])}

try:
    guarded_call(sys.argv[4], send, ceiling=sys.argv[1], caller=sys.argv[3])
except SpendLimitError as error:
    print(error, file=sys.stderr)
    sys.exit(4)
`;
  return new Promise<{ code: number; stderr: string }>((resolve, reject) => {
    execFile("python3", ["-c", script, ceiling, cost, caller, endpoint], {
      env: { ...process.env, HOME: dir, PYTHONPATH: path.resolve("python"), PYTHONDONTWRITEBYTECODE: "1",
        DATAFORSEO_LEDGER: ledger, DATAFORSEO_DAILY_CAP: "99", DATAFORSEO_LEDGER_SSH: undefined,
        DFS_HOLD: String(hold), ...extraEnv },
      timeout: 12_000,
    }, (error, _stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: error ? error.code as number : 0, stderr });
    });
  });
}

describe("shared spend ledger", () => {
  it("appends complete records from two processes", async () => {
    const script = `
      const { withLedgerLock } = require("./src/ledger.ts");
      const caller = process.argv[1];
      (async () => {
        for (let i = 0; i < 25; i++) {
          await withLedgerLock(process.env.DATAFORSEO_LEDGER, (record) => {
            record({ timestamp: new Date().toISOString(), endpoint: String(i), cost: 0.01, caller, cached: false });
          });
        }
      })().catch(e => { console.error(e); process.exitCode = 1; });
    `;
    const workers = await Promise.all(["one", "two"].map((caller) => node(["-e", script, caller])));
    expect(workers.map((worker) => worker.code)).toEqual([0, 0]);
    const rows = readLedger(ledger);
    expect(rows).toHaveLength(50);
    for (const caller of ["one", "two"]) {
      expect(rows.filter((row) => row.caller === caller).map((row) => Number(row.endpoint)))
        .toEqual(Array.from({ length: 25 }, (_, i) => i));
    }
  }, 12_000);

  it("rolls over at Stockholm midnight in winter and summer", () => {
    expect(spendDay(new Date("2026-12-08T22:59:59Z"))).toBe("2026-12-08");
    expect(spendDay(new Date("2026-12-08T23:00:00Z"))).toBe("2026-12-09");
    expect(spendDay(new Date("2026-07-08T21:59:59Z"))).toBe("2026-07-08");
    expect(spendDay(new Date("2026-07-08T22:00:00Z"))).toBe("2026-07-09");
    const entries = [
      { timestamp: "2026-12-08T22:59:59Z", endpoint, cost: 5, caller: "previous", cached: false },
      { timestamp: "2026-12-08T23:00:00Z", endpoint, cost: 1, caller: "current", cached: false },
    ];
    expect(spentOn(entries, "2026-12-09")).toBe(spendUnits(1));
    const pending = {
      type: "reservation" as const, id: "midnight", estimate: 2, pid: process.pid,
      timestamp: "2026-12-08T22:59:00Z", endpoint, caller: "overnight",
    };
    const afterMidnight = new Date("2026-12-08T23:01:00Z");
    expect(budgetSpend([...entries, pending], afterMidnight)).toBe(spendUnits(3));
    const settled = {
      timestamp: afterMidnight.toISOString(), endpoint, caller: "overnight",
      cost: 1.5, cached: false, reservationId: pending.id,
    };
    expect(budgetSpend([...entries, pending, settled], afterMidnight)).toBe(spendUnits(2.5));
  });

  it("refuses a concurrent request with exit 4 before sending it", async () => {
    fs.writeFileSync(ledger + ".lock", "2147483647\n");
    const results = await Promise.all(["stage-one", "stage-two"].map((caller) =>
      cli(["api", endpoint, "keyword=test", "--no-cache"], {
        DATAFORSEO_DAILY_CAP: "1", DATAFORSEO_RUN_CAP: "8", DATAFORSEO_CALLER: caller,
      })));
    expect(results.map((result) => result.code).sort()).toEqual([0, 4]);
    expect(results.find((result) => result.code === 4)?.stderr).toContain(
      "Spent today $0.750000, daily cap $1 (Europe/Stockholm)");
    expect(results.find((result) => result.code === 4)?.stderr).toContain('"spend_usd":0.75');
    expect(fs.readFileSync(path.join(dir, "requests"), "utf8")).toBe("POST\n");
    expect(charges()).toEqual([{
      timestamp: expect.any(String), endpoint, cost: 0.75, caller: expect.stringMatching(/^stage-/), cached: false,
      reservationId: expect.any(String),
    }]);
    expect(spentOn(readLedger(ledger), spendDay(new Date(charges()[0].timestamp)))).toBe(spendUnits(0.75));
  }, 12_000);

  it("requires a tag for charged requests and accepts --caller anywhere on the command line", async () => {
    const args = ["api", endpoint, "keyword=test", "--no-cache"];
    const missing = await cli(args, { DATAFORSEO_CALLER: "  " });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("require --caller <tag> or DATAFORSEO_CALLER");
    expect(fs.existsSync(ledger)).toBe(false);
    const tagged = await cli([...args, "--caller", "  explicit "], { DATAFORSEO_CALLER: "env-tag" });
    expect(tagged.code).toBe(0);
    expect(charges()).toMatchObject([{ caller: "explicit", cost: 0.75 }]);
  }, 12_000);

  it("runs free account calls untagged even at a zero cap", async () => {
    const env = { DATAFORSEO_CALLER: undefined, DATAFORSEO_DAILY_CAP: "0" };
    expect((await cli(["balance"], env)).code).toBe(0);
    expect((await cli(["api", "appendix/user_data"], env)).code).toBe(0);
    expect(charges()).toMatchObject([{ caller: "free", cost: 0 }, { caller: "free", cost: 0 }]);
    expect(fs.existsSync(path.join(dir, ".config", "dataforseo-cli", "alerts.log"))).toBe(false);
  }, 12_000);

  it("shares the hard $3 cap and deduplicates alerts across Python and the CLI", async () => {
    const args = ["--caller", "same-team", "api", endpoint, "keyword=bridge", "--no-cache"];
    const pythonCall = python("2.25", "2.25", "python-worker", true);
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(dir, "python-request"))).toBe(true));
      const env = { DATAFORSEO_DAILY_CAP: "99" };
      expect((await cli(args, env)).code).toBe(0);
      const refused = await cli(args, env);
      expect(refused.code).toBe(4);
      expect(refused.stderr).toContain('"spend_usd":3');
      expect(refused.stderr).toContain('"cap_usd":3');
      fs.unlinkSync(path.join(dir, "python-request"));
      const pythonRefused = await python("0.01", "0.01", "same-team");
      expect(pythonRefused.code).toBe(4);
      expect(pythonRefused.stderr).not.toContain('"spend_usd"');
      expect(fs.existsSync(path.join(dir, "python-request"))).toBe(false);
      expect(readAlerts()).toEqual([{
        timestamp: expect.any(String), day: spendDay(new Date()), caller: "same-team",
        endpoint, spend_usd: 3, cap_usd: 3,
      }]);
    } finally {
      fs.writeFileSync(path.join(dir, "release-python"), "");
      expect(await pythonCall).toMatchObject({ code: 0, stderr: "" });
    }
    expect(charges().map(({ caller, cost }) => [caller, cost])).toEqual([["same-team", 0.75], ["python-worker", 2.25]]);
    expect(fs.readFileSync(path.join(dir, "requests"), "utf8")).toBe("POST\n");
  }, 15_000);

  it("lets a Python cap refusal alert first and suppresses the CLI duplicate", async () => {
    fs.writeFileSync(ledger, JSON.stringify({
      timestamp: new Date().toISOString(), caller: "legacy", endpoint, cost: 3, cached: false,
    }) + "\n");
    const refused = await python("0.75", "0.75", "same-team");
    expect(refused.code).toBe(4);
    expect(refused.stderr).toContain('"spend_usd":3');
    const repeated = await cli(["api", endpoint, "keyword=bridge", "--caller", "same-team"]);
    expect(repeated.code).toBe(4);
    expect(repeated.stderr).not.toContain('"spend_usd"');
    expect(readAlerts()).toHaveLength(1);
  }, 12_000);

  it("uses the authoritative ledger over SSH and stops before HTTP when SSH fails", async () => {
    const bin = path.join(dir, "bin");
    const host = path.join(dir, "host");
    const remoteLedger = path.join(host, ".config", "dataforseo-cli", "spend-ledger.jsonl");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh
if [ "$DFS_MOCK_SSH_DOWN" = "yes" ]; then exit 255; fi
unset DATAFORSEO_LEDGER_SSH DATAFORSEO_LEDGER DATAFORSEO_DAILY_CAP
export HOME="$DFS_MOCK_SSH_HOME" PYTHONDONTWRITEBYTECODE=1
exec python3 "$DFS_MOCK_SSH_GUARD"
`, { mode: 0o700 });
    const remoteEnv = {
      PATH: bin + path.delimiter + process.env.PATH,
      DFS_MOCK_SSH_HOME: host,
      DFS_MOCK_SSH_GUARD: path.resolve("python/dfs_guard.py"),
      DATAFORSEO_LEDGER_SSH: "box",
    };
    expect((await python("2.25", "2.25", "mac-python", false, remoteEnv)).code).toBe(0);
    const args = ["api", endpoint, "keyword=bridge", "--caller", "mac-cli", "--no-cache"];
    expect((await cli(args, remoteEnv)).code).toBe(0);
    const refused = await cli(args, remoteEnv);
    expect(refused.code).toBe(4);
    expect(refused.stderr).toContain('"spend_usd":3');
    expect(readLedger(remoteLedger).filter((row) => "cost" in row)).toMatchObject([
      { caller: "mac-python", cost: 2.25 }, { caller: "mac-cli", cost: 0.75 },
    ]);
    expect((await cli(["spend"], remoteEnv)).stdout).toContain("\n" + ["today", spendDay(new Date()), 3].join("\t"));
    const unavailable = await cli(args, { ...remoteEnv, DFS_MOCK_SSH_DOWN: "yes" });
    expect(unavailable.code).toBe(1);
    expect(unavailable.stderr).toContain("shared ledger SSH failed");
    expect(fs.existsSync(ledger)).toBe(false);
    expect(fs.readFileSync(path.join(dir, "requests"), "utf8")).toBe("POST\n");
  }, 15_000);

  it("lets two processes overlap their HTTP requests when both fit the cap", async () => {
    const results = await Promise.all(["one", "two"].map((caller) =>
      cli(["api", endpoint, "keyword=overlap", "--no-cache"], {
        DATAFORSEO_DAILY_CAP: "1.5", DATAFORSEO_CALLER: caller,
      })));
    expect(results.map((result) => [result.code, result.stderr])).toEqual([
      [0, expect.stringContaining("cost=$0.7500")], [0, expect.stringContaining("cost=$0.7500")],
    ]);
    const entries = readLedger(ledger);
    expect(entries.slice(0, 2)).toMatchObject([
      { type: "reservation", estimate: 0.75, pid: expect.any(Number) },
      { type: "reservation", estimate: 0.75, pid: expect.any(Number) },
    ]);
    expect(charges().map((charge) => charge.reservationId).sort()).toEqual(
      entries.filter((row) => "id" in row).map((row) => row.id).sort());
  }, 12_000);

  it.each([
    { pid: 2_147_483_647, age: 0 },
    { pid: process.pid, age: 31_000 },
  ])("recovers a lock owned by a dead process or held over 30 seconds ($pid)", async ({ pid, age }) => {
    const lock = ledger + ".lock";
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "old-owner.json"), JSON.stringify({ pid, timestamp: Date.now() - age }));
    const result = await cli(["api", endpoint, "keyword=recover", "--no-cache"]);
    expect(result.code).toBe(0);
    expect(charges()).toHaveLength(1);
    expect(fs.existsSync(lock)).toBe(false);
  }, 12_000);

  it("counts an unsettled reservation before admitting another request", async () => {
    fs.writeFileSync(ledger, JSON.stringify({
      type: "reservation", id: "open", estimate: 0.75, pid: 2_147_483_647,
      timestamp: new Date().toISOString(), endpoint, caller: "crashed",
    }) + "\n");
    const result = await cli(["api", endpoint, "keyword=blocked", "--no-cache"], { DATAFORSEO_DAILY_CAP: "1" });
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("Spent today $0.750000");
    expect(fs.existsSync(path.join(dir, "requests"))).toBe(false);
  }, 12_000);

  it("times out clearly if the lock stays live for the entire wait", async () => {
    const lock = ledger + ".lock";
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "live-owner.json"), JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
    const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(30_000);
    try {
      await expect(withLedgerLock(ledger, () => {})).rejects.toThrow(
        "Timed out after 30 seconds waiting for spend ledger lock at " + fs.realpathSync(lock)
      );
      expect(fs.existsSync(lock)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("counts reservations older than ten minutes at their estimate until settled", () => {
    const now = new Date("2026-12-09T12:00:00Z");
    const stale = {
      type: "reservation", id: "stale", estimate: 0.75, pid: 2_147_483_647,
      timestamp: "2026-12-09T11:49:00Z", endpoint, caller: "crashed",
    } as const;
    const active = { ...stale, id: "active", timestamp: "2026-12-09T11:59:00Z" };
    expect(spentOn([stale, active], spendDay(now))).toBe(spendUnits(1.5));
    expect(spendRows([stale, active], now)[0].cost_usd).toBe(0.75);
    const settlement = {
      timestamp: stale.timestamp, endpoint, caller: stale.caller, cost: 0.25,
      cached: false, reservationId: stale.id,
    };
    expect(spentOn([stale, active, settlement], spendDay(now))).toBe(spendUnits(1));
    expect(spendRows([stale, active, settlement], now)[0].cost_usd).toBe(0.25);
  });

  it("settles a lost response at the estimate", async () => {
    const result = await cli(["api", endpoint, "keyword=lost", "--no-cache"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Mock response lost");
    expect(charges()).toMatchObject([{ cost: 0.75, reservationId: expect.any(String) }]);
  }, 12_000);

  it("honors the configured cap and ledger for a priced GET", async () => {
    const config = path.join(dir, ".config", "dataforseo-cli");
    fs.mkdirSync(config, { recursive: true });
    const file = path.join(dir, "configured.jsonl");
    fs.writeFileSync(path.join(config, "config.json"), JSON.stringify({ ledger: file, daily_cap_usd: 0.5 }));
    const result = await cli(["api", "merchant/google/sellers/ad_url/test"], {
      DATAFORSEO_LEDGER: undefined, DATAFORSEO_DAILY_CAP: undefined,
    });
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("daily cap $0.5");
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(path.join(dir, "requests"))).toBe(false);
  }, 12_000);

  it("records charges on failed responses and on a queue timeout, and skips historical retrieval costs", async () => {
    const failed = await cli(["api", endpoint, "keyword=failed"]);
    expect(failed.code).toBe(1);
    const queued = await cli(["api", endpoint, "keyword=queued", "--queue", "--timeout", "-1"]);
    expect(queued.stderr).toContain("Queue timeout");
    const get = await cli(["api", "serp/google/organic/task_get/advanced/test-task"], { DATAFORSEO_DAILY_CAP: "0" });
    expect(get.code).toBe(0);
    expect(charges().filter(({ cost }) => cost > 0).map(({ endpoint, cost }) => [endpoint, cost])).toEqual([
      [endpoint, 0.75], ["serp/google/organic/task_post", 0.75],
    ]);
  }, 12_000);

  it("uses a cached response after reaching the cap", async () => {
    const args = ["api", endpoint, "keyword=reused"];
    expect((await cli(args, { DATAFORSEO_DAILY_CAP: "0.75" })).code).toBe(0);
    const result = await cli(args, { DATAFORSEO_DAILY_CAP: "0.75", DATAFORSEO_CALLER: undefined });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("cost=$0.0000");
    expect(result.stderr).toContain("cached=yes");
    expect(charges()).toMatchObject([{ caller: "test-run", cost: 0.75 }]);
    expect(fs.readFileSync(path.join(dir, "requests"), "utf8")).toBe("POST\n");
  }, 12_000);

  it("reports today and the last seven dates with endpoint and caller totals in TSV", async () => {
    const today = spendDay(new Date());
    const prior = new Date(today);
    prior.setUTCDate(prior.getUTCDate() - 1);
    const beforeWindow = new Date(today);
    beforeWindow.setUTCDate(beforeWindow.getUTCDate() - 7);
    const entry: SpendEntry = { timestamp: new Date(today).toISOString(), endpoint, cost: 0.75, caller: "one", cached: false };
    const entries = [
      entry, { ...entry, cost: 0, cached: true },
      { ...entry, timestamp: prior.toISOString(), endpoint: "other", cost: 0.25, caller: "two" },
      { ...entry, timestamp: beforeWindow.toISOString(), cost: 3, caller: "outside" },
    ];
    fs.writeFileSync(ledger, entries.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const result = await cli(["spend"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toBe("period\tkey\tcost_usd");
    expect(lines[1]).toBe(`today\t${today}\t0.75`);
    expect(lines.filter((line) => line.startsWith("day\t"))).toHaveLength(7);
    expect(lines).toContain(`day\t${prior.toISOString().slice(0, 10)}\t0.25`);
    expect(lines).toContain(`endpoint\t${endpoint}\t0.75`);
    expect(lines).toContain("endpoint\tother\t0.25");
    expect(lines).toContain("caller\tone\t0.75");
    expect(lines).toContain("caller\ttwo\t0.25");
    expect(result.stdout).not.toContain("outside");
    expect(fs.existsSync(path.join(dir, "requests"))).toBe(false);
  }, 12_000);
});
