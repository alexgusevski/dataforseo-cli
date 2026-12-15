import * as fs from "fs";
import * as path from "path";
import { setTimeout as delay } from "timers/promises";

export interface SpendEntry {
  timestamp: string;
  endpoint: string;
  cost: number;
  caller: string;
  cached: boolean;
  reservationId?: string;
}

interface ReservationEntry {
  type: "reservation";
  id: string;
  estimate: number;
  pid: number;
  timestamp: string;
  endpoint: string;
  caller: string;
}

export type LedgerEntry = SpendEntry | ReservationEntry;

const stockholm = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Stockholm",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const USD_SCALE = 1e9;
const RESERVATION_TIMEOUT_MS = 10 * 60_000;
const LOCK_TIMEOUT_MS = 30_000;

export const spendDay = (date: Date): string => stockholm.format(date);
export const spendUnits = (usd: number): number => Math.round(usd * USD_SCALE);
export const usd = (units: number): number => units / USD_SCALE;

export function readLedger(file: string): LedgerEntry[] {
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return content.split("\n").flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      const entry = JSON.parse(line);
      if (typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp)) &&
          typeof entry.endpoint === "string" && typeof entry.caller === "string") {
        if (entry.type === "reservation" && typeof entry.id === "string" && entry.id &&
            Number.isFinite(entry.estimate) && entry.estimate >= 0 &&
            Number.isSafeInteger(entry.pid) && entry.pid > 0) return [entry];
        if (entry.type === undefined && Number.isFinite(entry.cost) && entry.cost >= 0 &&
            typeof entry.cached === "boolean" && (entry.reservationId === undefined ||
            (typeof entry.reservationId === "string" && entry.reservationId && !entry.cached))) return [entry];
      }
    } catch {
      // A malformed record could hide spend. Stop rather than silently dropping it.
    }
    throw new Error(`Invalid spend ledger record in ${file} at line ${index + 1}`);
  });
}

function isReservation(entry: LedgerEntry): entry is ReservationEntry {
  return "type" in entry;
}

function openReservations(entries: LedgerEntry[]): ReservationEntry[] {
  const settled = new Set(entries.flatMap((entry) =>
    !isReservation(entry) && entry.reservationId ? [entry.reservationId] : []));
  return entries.filter(isReservation).filter((entry) => !settled.has(entry.id));
}

export function pendingSpend(entries: LedgerEntry[], now: Date): number {
  const cutoff = now.getTime() - RESERVATION_TIMEOUT_MS;
  return openReservations(entries).reduce((total, entry) => total + (
    Date.parse(entry.timestamp) > cutoff ? spendUnits(entry.estimate) : 0
  ), 0);
}

function accountedSpend(entries: LedgerEntry[], reservationCutoff: number): SpendEntry[] {
  const charges = entries.filter((entry): entry is SpendEntry => !isReservation(entry));
  for (const entry of openReservations(entries)) {
    if (Date.parse(entry.timestamp) > reservationCutoff) continue;
    charges.push({
      timestamp: entry.timestamp, endpoint: entry.endpoint, caller: entry.caller,
      cost: entry.estimate, cached: false,
    });
  }
  return charges;
}

export function spentOn(entries: LedgerEntry[], day: string): number {
  return accountedSpend(entries, Infinity).reduce((total, entry) => total + (
    !entry.cached && spendDay(new Date(entry.timestamp)) === day ? spendUnits(entry.cost) : 0
  ), 0);
}

export function budgetSpend(entries: LedgerEntry[], now: Date): number {
  const day = spendDay(now);
  const previousDayPending = pendingSpend(entries.filter((entry) =>
    !isReservation(entry) || spendDay(new Date(entry.timestamp)) !== day), now);
  return spentOn(entries, day) + previousDayPending;
}

export function spendRows(entries: LedgerEntry[], now = new Date()) {
  const today = spendDay(now);
  // Shift calendar labels in UTC so the seven dates are consecutive even across DST.
  const calendar = new Date(today);
  const days = new Map<string, number>();
  const endpoints = new Map<string, number>();
  const callers = new Map<string, number>();
  for (let i = 0; i < 7; i++) {
    days.set(calendar.toISOString().slice(0, 10), 0);
    calendar.setUTCDate(calendar.getUTCDate() - 1);
  }
  for (const entry of accountedSpend(entries, now.getTime() - RESERVATION_TIMEOUT_MS)) {
    const day = spendDay(new Date(entry.timestamp));
    if (!days.has(day) || entry.cached || entry.cost === 0) continue;
    const cost = spendUnits(entry.cost);
    days.set(day, days.get(day)! + cost);
    endpoints.set(entry.endpoint, (endpoints.get(entry.endpoint) ?? 0) + cost);
    callers.set(entry.caller, (callers.get(entry.caller) ?? 0) + cost);
  }
  const buckets = [
    { period: "day", totals: [...days] },
    { period: "endpoint", totals: [...endpoints].sort(([a], [b]) => a.localeCompare(b)) },
    { period: "caller", totals: [...callers].sort(([a], [b]) => a.localeCompare(b)) },
  ];
  return [
    { period: "today", key: today, cost_usd: usd(days.get(today)!) },
    ...buckets.flatMap(({ period, totals }) => totals.map(([key, cost]) => ({ period, key, cost_usd: usd(cost) }))),
  ];
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function lockIsStale(owner: string, mtime: number): boolean {
  const content = fs.readFileSync(owner, "utf8");
  let timestamp = mtime;
  // The old lock format stored just the PID. Malformed or empty locks age out by mtime.
  let pid = Number(content);
  try {
    const info = JSON.parse(content);
    if (info && typeof info === "object") {
      pid = info.pid;
      const time = typeof info.timestamp === "string" ? Date.parse(info.timestamp) : info.timestamp;
      if (Number.isFinite(time)) timestamp = time;
    }
  } catch {
    // Fall back to the file's modification time.
  }
  return Date.now() - timestamp >= LOCK_TIMEOUT_MS ||
    (Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff && !pidIsAlive(pid));
}

function unlinkIfPresent(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function removeEmptyLock(lock: string): void {
  try {
    fs.rmdirSync(lock);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(errorCode(error) ?? "")) throw error;
  }
}

function clearStaleLock(lock: string): boolean {
  try {
    const info = fs.lstatSync(lock);
    if (info.isDirectory()) {
      const [name] = fs.readdirSync(lock);
      if (name) {
        const owner = path.join(lock, name);
        if (!lockIsStale(owner, fs.statSync(owner).mtimeMs)) return false;
        unlinkIfPresent(owner);
      }
      removeEmptyLock(lock);
    } else if (info.isFile()) {
      if (!lockIsStale(lock, info.mtimeMs)) return false;
      // A legacy file can race with publication of a directory. Unlink cannot remove a directory.
      try {
        unlinkIfPresent(lock);
      } catch (error) {
        if (errorCode(error) !== "EISDIR" && errorCode(error) !== "EPERM") throw error;
        if (!fs.lstatSync(lock).isDirectory()) throw error;
      }
    } else {
      throw new Error(`Invalid spend ledger lock at ${lock}`);
    }
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "EISDIR"].includes(errorCode(error) ?? "")) throw error;
  }
  return true;
}

function tryAcquireLock(lock: string): string | undefined {
  const candidate = fs.mkdtempSync(`${lock}-`);
  const name = `${path.basename(candidate)}.json`;
  const owner = { pid: process.pid, timestamp: Date.now() };
  try {
    fs.writeFileSync(path.join(candidate, name), JSON.stringify(owner), { mode: 0o600 });
    // Publish the nonempty directory atomically. Stale waiters can only unlink the
    // previous owner's unique file, and rmdir cannot remove a new, nonempty lock.
    fs.renameSync(candidate, lock);
    return path.join(lock, name);
  } catch (error) {
    fs.rmSync(candidate, { recursive: true, force: true });
    if (!["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(errorCode(error) ?? "")) throw error;
  }
}

async function acquireLock(lock: string): Promise<string> {
  const deadline = performance.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    if (clearStaleLock(lock)) {
      const owner = tryAcquireLock(lock);
      if (owner) return owner;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error(`Timed out after 30 seconds waiting for spend ledger lock at ${lock}`);
    await delay(Math.min(50, remaining));
  }
}

async function withAppendLock<T>(
  file: string,
  action: (append: (line: string) => void, file: string) => T,
): Promise<T> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Resolve aliases through symlinked directories and existing ledger symlinks.
  file = fs.existsSync(file) ? fs.realpathSync(file) : path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
  const lock = file + ".lock";
  const owner = await acquireLock(lock);
  const assertOwner = () => {
    if (!fs.existsSync(owner)) throw new Error(`Lost spend ledger lock at ${lock}`);
  };
  try {
    // Prove the ledger can be opened for writing before sending any request.
    const fd = fs.openSync(file, "a", 0o600);
    try {
      return action((entry) => {
        assertOwner();
        const line = Buffer.from(entry + "\n");
        if (fs.writeSync(fd, line) !== line.length) throw new Error(`Incomplete spend write to ${file}`);
        fs.fsyncSync(fd);
        // A process paused past the lock expiry may leave a reservation but must not send it.
        assertOwner();
      }, file);
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    unlinkIfPresent(owner);
    removeEmptyLock(lock);
  }
}

export function withLedgerLock<T>(
  file: string,
  action: (record: (entry: LedgerEntry) => void, read: () => LedgerEntry[]) => T,
): Promise<T> {
  return withAppendLock(file, (append, resolved) => action(
    (entry) => append(JSON.stringify(entry)), () => readLedger(resolved),
  ));
}

export async function alertDailyCap(
  file: string, now: Date, caller: string, endpoint: string, spent: number, cap: number,
): Promise<void> {
  const day = spendDay(now);
  await withAppendLock(file, (append, resolved) => {
    for (const line of fs.readFileSync(resolved, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const alert = JSON.parse(line);
      if (alert.day === day && alert.caller === caller) return;
    }
    const line = JSON.stringify({ timestamp: now.toISOString(), day, caller, endpoint, spend_usd: usd(spent), cap_usd: cap });
    append(line);
    process.stderr.write(line + "\n");
  });
}
