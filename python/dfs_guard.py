"""Reserve DataForSEO spend before sending a request. Python 3.9+, standard library only."""

import errno
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager, suppress
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from urllib.request import build_opener, HTTPRedirectHandler
from uuid import uuid4
from zoneinfo import ZoneInfo

_STOCKHOLM = ZoneInfo("Europe/Stockholm")
_SCALE = 1_000_000_000
_LOCK_TIMEOUT = 30
_RESERVATION_TIMEOUT = timedelta(minutes=10)
_FREE_GET = re.compile(r"appendix/.+|serp/google/(?:organic|news)/task_get/advanced/[^/]+")


class GuardError(RuntimeError):
    """The request could not be admitted safely."""


class SpendLimitError(GuardError):
    """The request would exceed the shared daily cap."""


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def open_once(request, timeout):
    """Open one urllib request without following redirects."""
    return build_opener(_NoRedirect).open(request, timeout=timeout)


def _timestamp(now):
    return now.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _parse_timestamp(value):
    if not isinstance(value, str):
        raise ValueError("Invalid timestamp")
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return result if result.tzinfo else result.replace(tzinfo=timezone.utc)


def _day(now):
    return now.astimezone(_STOCKHOLM).date().isoformat()


def _units(value):
    try:
        if isinstance(value, bool):
            raise ValueError
        number = Decimal(str(value))
        if not number.is_finite() or not 0 <= number or not math.isfinite(float(number)):
            raise ValueError
        return int((number * _SCALE).to_integral_value(rounding=ROUND_HALF_UP))
    except (InvalidOperation, ValueError, OverflowError) as exc:
        raise ValueError("Expected a finite non-negative USD amount") from exc


def _settings():
    root = Path.home() / ".config/dataforseo-cli"
    try:
        config = json.loads((root / "config.json").read_text())
    except FileNotFoundError:
        config = {}
    if not isinstance(config, dict):
        raise GuardError("Invalid DataForSEO CLI configuration")
    default_ledger = config.get("ledger")
    ledger = os.environ.get("DATAFORSEO_LEDGER", root / "spend-ledger.jsonl" if default_ledger is None else default_ledger)
    if not isinstance(ledger, (str, Path)) or not str(ledger).strip():
        raise GuardError("DATAFORSEO_LEDGER or config ledger must be a file path")
    ledger = Path(ledger)
    if str(ledger).startswith("~/"):
        ledger = ledger.expanduser()
    configured_cap = config.get("daily_cap_usd")
    cap = min(_units(os.environ.get("DATAFORSEO_DAILY_CAP", 3 if configured_cap is None else configured_cap)), 3 * _SCALE)
    return ledger, root / "alerts.log", cap


def _ledger_ssh():
    if "DATAFORSEO_LEDGER_SSH" in os.environ:
        return os.environ["DATAFORSEO_LEDGER_SSH"]
    try:
        return (Path.home() / ".config/dataforseo-cli/ledger-ssh").read_text().strip()
    except FileNotFoundError:
        return None


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _stale(owner):
    created = owner.stat().st_mtime
    value = owner.read_text()
    try:
        value = json.loads(value)
    except ValueError:
        value = None
    pid = value
    if isinstance(value, dict):
        pid = value.get("pid")
        stamp = value.get("timestamp")
        if isinstance(stamp, (int, float)) and math.isfinite(stamp):
            created = stamp / 1000
        elif isinstance(stamp, str):
            with suppress(ValueError):
                created = _parse_timestamp(stamp).timestamp()
    return time.time() - created >= _LOCK_TIMEOUT or (
        type(pid) is int and 0 < pid <= 0x7FFFFFFF and not _pid_alive(pid)
    )


def _rmdir(path):
    try:
        path.rmdir()
    except OSError as exc:
        if exc.errno not in (errno.ENOENT, errno.ENOTDIR, errno.ENOTEMPTY, errno.EEXIST):
            raise


def _clear_stale(lock):
    try:
        if lock.is_symlink():
            raise GuardError(f"Invalid spend ledger lock at {lock}")
        if lock.is_dir():
            owner = next(lock.iterdir(), None)
            if owner is not None:
                if not _stale(owner):
                    return False
                owner.unlink(missing_ok=True)
            _rmdir(lock)
        elif lock.is_file():
            if not _stale(lock):
                return False
            try:
                lock.unlink(missing_ok=True)
            except (IsADirectoryError, PermissionError):
                if not lock.is_dir():
                    raise
        elif lock.exists():
            raise GuardError(f"Invalid spend ledger lock at {lock}")
    except (FileNotFoundError, NotADirectoryError, IsADirectoryError):
        pass
    return True


def _acquire(lock):
    deadline = time.monotonic() + _LOCK_TIMEOUT
    while True:
        if _clear_stale(lock):
            candidate = Path(tempfile.mkdtemp(prefix=f"{lock.name}-", dir=lock.parent))
            owner = candidate / f"{candidate.name}.json"
            try:
                owner.write_text(json.dumps({"pid": os.getpid(), "timestamp": int(time.time() * 1000)}))
                candidate.rename(lock)
                return lock / owner.name
            except OSError as exc:
                if exc.errno not in (errno.ENOTEMPTY, errno.EEXIST, errno.ENOTDIR, errno.EISDIR):
                    raise
            finally:
                owner.unlink(missing_ok=True)
                _rmdir(candidate)
        if time.monotonic() >= deadline:
            raise GuardError(f"Timed out after 30 seconds waiting for spend ledger lock at {lock}")
        time.sleep(0.05)


@contextmanager
def _append_lock(file):
    file.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    file = file.resolve()
    lock = file.with_name(file.name + ".lock")
    owner = _acquire(lock)
    try:
        fd = os.open(file, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
        try:
            def append(entry):
                if not owner.exists():
                    raise GuardError(f"Lost spend ledger lock at {lock}")
                line = (json.dumps(entry, separators=(",", ":"), ensure_ascii=False) + "\n").encode()
                if os.write(fd, line) != len(line):
                    raise GuardError(f"Incomplete spend write to {file}")
                os.fsync(fd)
                if not owner.exists():
                    raise GuardError(f"Lost spend ledger lock at {lock}")
                return line.decode()

            yield file, append
        finally:
            os.close(fd)
    finally:
        owner.unlink(missing_ok=True)
        _rmdir(lock)


def _read(file):
    for number, line in enumerate(file.read_text().split("\n"), 1):
        if not line.strip():
            continue
        try:
            entry = json.loads(line)
            _parse_timestamp(entry["timestamp"])
            if not isinstance(entry["endpoint"], str) or not isinstance(entry["caller"], str):
                raise ValueError
            if entry.get("type") == "reservation":
                if not isinstance(entry.get("id"), str) or not entry["id"] or not 0 < entry["pid"] <= 2**53 - 1 or type(entry["pid"]) is not int:
                    raise ValueError
                cost = entry["estimate"]
            else:
                if "type" in entry or type(entry["cached"]) is not bool:
                    raise ValueError
                if "reservationId" in entry and (entry["cached"] or not isinstance(entry["reservationId"], str) or not entry["reservationId"]):
                    raise ValueError
                cost = entry["cost"]
            if type(cost) not in (int, float):
                raise ValueError
            _units(cost)
        except (ValueError, TypeError, KeyError) as exc:
            raise GuardError(f"Invalid spend ledger record in {file} at line {number}") from exc
        yield entry


def _budget_spend(entries, now):
    day = _day(now)
    settled = {entry.get("reservationId") for entry in entries if "type" not in entry}
    spend = 0
    for entry in entries:
        timestamp = _parse_timestamp(entry["timestamp"])
        today = _day(timestamp) == day
        if entry.get("type") == "reservation":
            if entry["id"] not in settled and (today or timestamp > now - _RESERVATION_TIMEOUT):
                spend += _units(entry["estimate"])
        elif today and not entry["cached"]:
            spend += _units(entry["cost"])
    return spend


def _alert(file, now, caller, endpoint, spent, cap):
    day = _day(now)
    with _append_lock(file) as (resolved, append):
        for line in resolved.read_text().split("\n"):
            if not line.strip():
                continue
            alert = json.loads(line)
            if alert["day"] == day and alert["caller"] == caller:
                return
        sys.stderr.write(append({"timestamp": _timestamp(now), "day": day, "caller": caller,
                                 "endpoint": endpoint, "spend_usd": spent / _SCALE, "cap_usd": cap / _SCALE}))


def _reserve(ledger, alerts, cap, caller, endpoint, reserve, *, remote=False):
    with _append_lock(ledger) as (resolved, append):
        now = datetime.now(timezone.utc)
        spent = _budget_spend(list(_read(resolved)), now)
        if reserve == 0 or spent + reserve <= cap:
            identifier = ("ssh-" if remote else "") + uuid4().hex
            timestamp = _timestamp(now)
            entry = {"type": "reservation", "id": identifier, "estimate": reserve / _SCALE,
                     "pid": os.getpid(), "timestamp": timestamp, "endpoint": endpoint, "caller": caller}
            append(entry)
            return identifier, resolved
    message = (f"Daily spend cap exceeded. Spent today ${spent / _SCALE:.6f}, "
               f"daily cap ${cap / _SCALE:g} (Europe/Stockholm), "
               f"estimated request ${reserve / _SCALE:.6f}.")
    try:
        _alert(alerts, now, caller, endpoint, spent, cap)
    except (OSError, ValueError, GuardError) as exc:
        raise SpendLimitError(f"{message} Could not write cap alert: {exc}") from exc
    raise SpendLimitError(message)


def _record_charge(append, identifier, actual, endpoint, caller):
    append({"timestamp": _timestamp(datetime.now(timezone.utc)), "endpoint": endpoint,
            "cost": actual / _SCALE, "caller": caller, "cached": False, "reservationId": identifier})


def _settle_remote(ledger, identifier, actual):
    with _append_lock(ledger) as (resolved, append):
        entries = list(_read(resolved))
        if any(entry.get("reservationId") == identifier for entry in entries):
            return
        reservation = next((entry for entry in entries if entry.get("id") == identifier), None)
        if reservation is None or not identifier.startswith("ssh-"):
            raise GuardError("Unknown DataForSEO spend reservation")
        _record_charge(append, identifier, actual, reservation["endpoint"], reservation["caller"])


def _recent_entries(entries, now):
    first_day = (now.astimezone(_STOCKHOLM).date() - timedelta(days=6)).isoformat()
    recent = [entry for entry in entries if _day(_parse_timestamp(entry["timestamp"])) >= first_day]
    reserved = {entry["id"] for entry in recent if entry.get("type") == "reservation" and entry["estimate"] > 0}
    return [entry for entry in recent if entry.get("cost", 0) > 0 or entry.get("id") in reserved
            or entry.get("reservationId") in reserved]


def _remote(ssh, message):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.@-]*", ssh):
        raise GuardError("DATAFORSEO_LEDGER_SSH must be an SSH host alias or user@host")
    command = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", ssh, "python3", "~/.local/lib/dfs_guard.py"]
    try:
        result = subprocess.run(command, input=json.dumps(message), capture_output=True, text=True, timeout=40)
        if result.stderr:
            sys.stderr.write(result.stderr)
        if result.returncode:
            raise GuardError(f"DataForSEO shared ledger SSH exited {result.returncode}")
        reply = json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        raise GuardError(f"DataForSEO shared ledger unavailable: {exc}") from exc
    if reply.get("limit"):
        raise SpendLimitError(reply["message"])
    if "error" in reply:
        raise GuardError(reply["error"])
    return reply


def api_url(endpoint):
    if not isinstance(endpoint, str) or not re.fullmatch(r"[A-Za-z0-9_-]+(?:/[A-Za-z0-9_.-]+)*", endpoint):
        raise GuardError("Invalid DataForSEO endpoint")
    if any(part in (".", "..") for part in endpoint.split("/")):
        raise GuardError("Invalid DataForSEO endpoint")
    return f"https://api.dataforseo.com/v3/{endpoint}"


def _reported_cost(body):
    def cost(value):
        return _units(value) if type(value) in (int, float) else None

    if not isinstance(body, dict):
        return None
    with suppress(ValueError):
        top = cost(body.get("cost"))
        if top is not None:
            return top
    tasks = body.get("tasks")
    if isinstance(tasks, list) and tasks:
        try:
            charges = [cost(task.get("cost")) for task in tasks]
            if all(value is not None for value in charges):
                return sum(charges)
        except (ValueError, AttributeError):
            pass
    return None


def guarded_call(endpoint, send, *, method="POST", caller=None, ceiling=None, response_body=None):
    """Call send(url) once, returning its original result, with a durable reservation.

    Supply a conservative USD ceiling for every paid call. The HTTP transport must
    disable redirects and retries. The response is a dict or has a .json() method,
    or response_body(result) can supply the decoded DataForSEO envelope. Ambiguous
    failures retain the ceiling. The task_get envelope contains a historic charge.
    """
    url = api_url(endpoint)
    method = method.upper()
    free = (method == "GET" and _FREE_GET.fullmatch(endpoint) is not None
            or method == "POST" and endpoint == "appendix/webhook_resend")
    caller = os.environ.get("DATAFORSEO_CALLER", "") if caller is None else caller
    if not isinstance(caller, str) or re.search(r"[\x00-\x1f\x7f]", caller.strip()):
        raise GuardError("Caller tag must be a single line without control characters")
    caller = caller.strip()
    if not caller and not free:
        raise GuardError("Paid DataForSEO requests require a caller tag or DATAFORSEO_CALLER")
    caller = caller or "free"
    try:
        reserve = 0 if free else _units(ceiling)
    except ValueError as exc:
        raise GuardError("Paid DataForSEO requests require a positive cost ceiling") from exc
    if not free and reserve <= 0:
        raise GuardError("Paid DataForSEO requests require a positive cost ceiling")

    ledger, alerts, cap = _settings()
    ssh = _ledger_ssh()
    if ssh is None:
        identifier, ledger = _reserve(ledger, alerts, cap, caller, endpoint, reserve)
    else:
        reply = _remote(ssh, {"action": "reserve", "caller": caller, "endpoint": endpoint,
                              "estimate": reserve / _SCALE, "cap": cap / _SCALE})
        identifier = reply["id"]

    actual = reserve
    try:
        result = send(url)
        if not (free and "/task_get/" in endpoint):
            try:
                body = response_body(result) if response_body else result if isinstance(result, dict) else result.json()
                reported = _reported_cost(body)
                if reported is not None:
                    actual = reported
            except (ValueError, AttributeError, TypeError):
                pass
        return result
    finally:
        if ssh is None:
            with _append_lock(ledger) as (_, append):
                _record_charge(append, identifier, actual, endpoint, caller)
        else:
            _remote(ssh, {"action": "settle", "id": identifier, "cost": actual / _SCALE})


def _dispatch(message):
    ledger, alerts, cap = _settings()
    action = message["action"]
    if action == "read":
        with _append_lock(ledger) as (resolved, _):
            return {"entries": _recent_entries(_read(resolved), datetime.now(timezone.utc))}
    if action == "settle":
        _settle_remote(ledger, message["id"], _units(message["cost"]))
        return {}
    if action == "reserve":
        caller = message["caller"]
        endpoint = message["endpoint"]
        if not caller or not endpoint or re.search(r"[\x00-\x1f\x7f]", caller + endpoint):
            raise GuardError("Invalid DataForSEO caller or endpoint")
        identifier, _ = _reserve(ledger, alerts, min(cap, _units(message["cap"])), caller, endpoint,
                                 _units(message["estimate"]), remote=True)
        return {"id": identifier}
    raise GuardError("Unrecognized DataForSEO ledger operation")


if __name__ == "__main__":
    try:
        print(json.dumps(_dispatch(json.load(sys.stdin))))
    except SpendLimitError as exc:
        print(json.dumps({"limit": True, "message": str(exc)}))
    except (GuardError, OSError, ValueError, TypeError, KeyError) as exc:
        print(json.dumps({"error": str(exc)}))
