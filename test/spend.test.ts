import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLedger, spendDay, spendRows, spentOn, spendUnits, SpendEntry, withLedgerLock } from "../src/ledger";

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
    require(${JSON.stringify(path.resolve("src/config.ts"))}).getAuthHeader = () => "";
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
  const cache = path.join(dir, ".cache", "dataforseo-cli");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, "prices.json"), JSON.stringify(prices));
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function node(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const env = { ...process.env, DFS_TEST_DIR: dir, DATAFORSEO_LEDGER: ledger, DATAFORSEO_DAILY_CAP: "5",
      DATAFORSEO_RUN_CAP: undefined, DATAFORSEO_CALLER: undefined, ...extraEnv };
    execFile(process.execPath, ["-r", "ts-node/register/transpile-only", "-r", preload, ...args],
      { env, timeout: 10_000 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ code: error ? error.code as number : 0, stdout, stderr });
      });
  });
}

const cli = (args: string[], env?: NodeJS.ProcessEnv) => node(["src/index.ts", ...args], env);
const charges = () => readLedger(ledger).filter((row): row is SpendEntry => !("type" in row));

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
    expect(results.find((result) => result.code === 4)?.stderr).toContain("DATAFORSEO_DAILY_CAP");
    expect(fs.readFileSync(path.join(dir, "requests"), "utf8")).toBe("POST\n");
    expect(charges()).toEqual([{
      timestamp: expect.any(String), endpoint, cost: 0.75, caller: expect.stringMatching(/^stage-/), cached: false,
      reservationId: expect.any(String),
    }]);
    expect(spentOn(readLedger(ledger), spendDay(new Date(charges()[0].timestamp)))).toBe(spendUnits(0.75));
  }, 12_000);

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
    const result = await cli(args, { DATAFORSEO_DAILY_CAP: "0.75" });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("cost=$0.0000");
    expect(result.stderr).toContain("cached=yes");
    expect(charges()).toMatchObject([{ caller: process.cwd(), cost: 0.75 }]);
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
