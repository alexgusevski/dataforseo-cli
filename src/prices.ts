import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { randomUUID } from "crypto";

// The account's price list comes free with appendix/user_data. We keep only the
// `price` tree (no login or balance) and refresh it once a day.
const FILE = path.join(os.homedir(), ".cache", "dataforseo-cli", "prices.json");
const TTL_MS = 24 * 3600 * 1000;

type PriceLine = { cost_type: string; cost: number };
const SEARCH_OPERATOR = /\b[a-z][a-z_]*:\S/i;

export interface Price {
  perRequest: number;
  perResult: number;
}

export function savePrices(price: any): void {
  const pending = `${FILE}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(pending, JSON.stringify(price), { mode: 0o600 });
    fs.renameSync(pending, FILE);
  } catch {
    try {
      fs.rmSync(pending, { force: true });
    } catch {
      // The price cache is optional.
    }
  }
}

export function cachedPrices(): any | null {
  try {
    const stat = fs.statSync(FILE);
    if (Date.now() - stat.mtimeMs > TTL_MS) return null;
    return JSON.parse(fs.readFileSync(FILE, "utf-8"));
  } catch {
    return null;
  }
}

// Walk the price tree along the endpoint path, skipping segments the tree does not
// split on (e.g. "google" in serp/google/organic/live/advanced).
export function priceFor(tree: any, endpoint: string, priority = "priority_normal"): Price | null {
  if (!tree) return null;
  let node = tree;
  for (const seg of endpoint.split("/")) {
    if (node && typeof node === "object" && seg in node) node = node[seg];
  }
  for (const k of ["", "advanced", "live", "regular"]) {
    const n = k ? node?.[k] : node;
    const lines: PriceLine[] | undefined = n?.[priority];
    if (Array.isArray(lines)) {
      const sum = (t: string) => lines.filter((l) => l.cost_type === t).reduce((a, l) => a + l.cost, 0);
      return { perRequest: sum("per_request"), perResult: sum("per_result") };
    }
  }
  return null;
}

// Estimated USD for a body (array of tasks). Per-result prices assume `limit` results (100 if unset).
export function estimate(tree: any, endpoint: string, body: any): number | null {
  // This path has a separate price leaf from content parsing of an existing crawl.
  const pricePath = endpoint === "on_page/content_parsing/live" ? "on_page/content_parsing_live" : endpoint;
  const tasks: any[] = Array.isArray(body) ? body : body ? [body] : [{}];
  let total = 0;
  for (const t of tasks) {
    const queued = endpoint.endsWith("/task_post");
    const price = priceFor(tree, pricePath, queued && t?.priority === 2 ? "priority_high" : "priority_normal");
    if (!price) return null;
    const limit = endpoint === "on_page/task_post" ? t?.max_crawl_pages : t?.limit;
    const n = typeof limit === "number" && limit > 0 ? limit
      : Array.isArray(t?.targets) ? t.targets.length
      : Array.isArray(t?.keywords) ? t.keywords.length : 100;
    let requestCost = price.perRequest;
    if (endpoint.startsWith("serp/")) {
      // SERP depth can require multiple billed pages even within one task.
      const pages = Math.max(1, Math.ceil((t?.depth ?? 10) / 10), t?.max_crawl_pages ?? 0);
      const extraPage = t?.resolve_poisoned_results === true ? 1 : 0;
      requestCost *= pages + extraPage;
      const featureCost = queued ? 0.0006 : 0.002;
      if (t?.load_async_ai_overview === true) requestCost += featureCost;
      if (t?.calculate_rectangles === true) requestCost += featureCost;
      requestCost += Math.max(0, t?.people_also_ask_click_depth ?? 0) * 0.00015;
      if (endpoint.startsWith("serp/google/") && SEARCH_OPERATOR.test(t?.keyword ?? "")) requestCost *= 5;
    }
    total += requestCost + price.perResult * n;
  }
  return Math.round(total * 1e9) / 1e9;
}

// Flat "path = price" lines for `dataforseo-cli prices`.
export function flatten(tree: any): { endpoint: string; per_request: number; per_result: number }[] {
  const out: { endpoint: string; per_request: number; per_result: number }[] = [];
  const walk = (node: any, trail: string[]) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node.priority_normal)) {
      const p = priceFor({ x: node }, "x")!;
      out.push({ endpoint: trail.join("/"), per_request: p.perRequest, per_result: p.perResult });
      return;
    }
    for (const k of Object.keys(node)) walk(node[k], [...trail, k]);
  };
  walk(tree, []);
  return out;
}
