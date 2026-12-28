#!/usr/bin/env python3
"""Twin Gauntlet — arena executor worker.

Claims queued runs from the Convex deployment (token-guarded HTTP
routes), executes submitted Python code gate-by-gate in Daytona
sandboxes, and reports raw return values back. Expectations never
enter the sandbox and never pass through this worker: Convex compares.

Run it through the Daytona connector wrapper so the API key surrogate
is in the child environment (never the real key, never logged):

  TG_EXECUTOR_TOKEN=<bridge token> \
  python3 <vault-key-helper> \
    <python-with-daytona-sdk> \
    executor.py

Environment:
  TG_CONVEX_SITE     Convex site URL (default: the dev deployment)
  TG_EXECUTOR_TOKEN  bridge token matching the deployment's EXECUTOR_TOKEN
  TG_POLL_SEC        idle poll interval (default 2)
"""

from __future__ import annotations

import base64
import json
import math
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(
    0,
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "spike"),
)
from spike import build_client, create_sandbox, patch_sandbox_proxy  # noqa: E402

import httpx  # noqa: E402

SITE = os.environ.get("TG_CONVEX_SITE", "https://outgoing-snail-557.convex.site")
TOKEN = os.environ.get("TG_EXECUTOR_TOKEN", "")
POLL_SEC = float(os.environ.get("TG_POLL_SEC", "2"))
CODE_RUN_TIMEOUT_SEC = 20

# The runner's result line carries a fixed marker. Submitted code can
# print anything to stdout — including JSON that looks like a result —
# so the executor only ever trusts a line that starts with the marker,
# and validates every field on it before reporting (see run_one_gate).
# A forged marker line can still only describe the forger's own run:
# expectations never enter the sandbox, so it cannot change a verdict
# or touch the other lane. What it must never do is poison the report
# to Convex — that is what the field validation below is for.
RESULT_MARKER = "__TG_RESULT__:"

RUNNER = """
import base64, json, time
{code}
_fn = globals().get({fname})
_arg = json.loads(base64.b64decode({arg_b64}).decode("utf-8"))
if _fn is None:
    print("__TG_RESULT__:" + json.dumps({{"valueJson": None, "error": "FunctionMissing", "ms": 0.0}}))
else:
    _t0 = time.monotonic_ns()
    try:
        _val = _fn(_arg)
        _err = None
    except Exception as _e:
        _val, _err = None, type(_e).__name__
    _ms = (time.monotonic_ns() - _t0) / 1e6
    if _err is not None:
        print("__TG_RESULT__:" + json.dumps({{"valueJson": None, "error": _err, "ms": _ms}}))
    else:
        try:
            _vj = json.dumps(_val)
        except (TypeError, ValueError):
            _vj, _err = None, "UnserializableResult"
        print("__TG_RESULT__:" + json.dumps({{"valueJson": _vj, "error": _err, "ms": _ms}}))
"""


# Convex HTTP transport: one shared client with the proxy named
# explicitly. A default trust_env client fails on this VM (the
# NO_PROXY list contains entries httpx cannot parse, and the proxy
# answers 407 to the env-derived configuration), while the explicit
# proxy URL works — verified live after the 2026-12-28 VM reboot
# changed the proxy's behavior. The Daytona SDK path is unaffected
# (spike.patch_sandbox_proxy handles its own proxy wiring).
_PROXY = (
    os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or None
)
_http = httpx.Client(proxy=_PROXY, trust_env=False, timeout=30.0)


def http_post(path: str, payload: dict) -> dict:
    resp = _http.post(
        SITE + path,
        json=payload,
        headers={"authorization": f"Bearer {TOKEN}"},
    )
    resp.raise_for_status()
    return resp.json()


def claim() -> dict | None:
    data = http_post("/executor/claim", {})
    return data.get("job")


def report(payload: dict) -> None:
    http_post("/executor/report", payload)


# Error names the executor/runner generate themselves. A submitted
# program can raise an exception class with ANY __name__ (via type()),
# including these — an in-band name that collides would be
# indistinguishable from the real thing in the carved record (a user
# exception named "Timeout" looks exactly like a gate that timed
# out). In-band collisions are therefore suffixed, and every in-band
# name is length-capped: a class name is built at runtime, so the
# 20,000-char code limit does NOT bound it (a multi-MB name would
# otherwise be stored and shipped to every viewer of the record).
RESERVED_ERROR_NAMES = {
    "Timeout",
    "NoResult",
    "LoadError",
    "UnserializableResult",
    "UnparsableResult",
    "FunctionMissing",
    "OversizedResult",
}
ERROR_NAME_MAX = 64

# A gate's raw return value is reported to Convex and stored (Convex
# keeps the first 1,000 chars for the record). Anything larger is a
# failed gate, never a bigger report: an unbounded valueJson used to
# make the report itself fail on Convex's size limits, and the job
# exception handler then voided the match as an arena fault — a
# losing code could turn its match into a no-contest (audit C-2).
VALUE_JSON_MAX = 2000


def sanitize_error_name(name) -> str | None:
    if not name:
        return None
    name = str(name)[:ERROR_NAME_MAX]
    if name in RESERVED_ERROR_NAMES:
        return f"{name} (in code)"
    return name


def is_timeout_error(e: Exception) -> bool:
    text = f"{type(e).__name__}: {e}"
    return "408" in text or "timeout" in text.lower()


def run_one_gate(sandbox, code: str, function_name: str, arg) -> dict:
    """One code_run for one gate. Code-side failures come back in-band;
    only API-level problems raise (timeout is converted to a gate
    failure, everything else propagates as an infra error).

    The result is read from the LAST stdout line carrying
    RESULT_MARKER — never from an unmarked line, so a bare JSON line
    printed by the submitted code (with or without a following
    sys.exit) is ignored. Every field of the marked line is validated
    before it is reported: a non-finite `ms` or an oversized
    `valueJson` makes the gate a code-side failure, not a poisoned
    report (audit C-2)."""
    src = RUNNER.format(
        code=code,
        fname=json.dumps(function_name),
        arg_b64=json.dumps(
            base64.b64encode(json.dumps(arg).encode("utf-8")).decode("ascii")
        ),
    )
    try:
        resp = sandbox.process.code_run(src, timeout=CODE_RUN_TIMEOUT_SEC)
    except Exception as e:  # noqa: BLE001
        if is_timeout_error(e):
            return {"valueJson": None, "errorName": "Timeout", "functionMs": 0.0}
        raise
    lines = [ln for ln in (resp.result or "").splitlines() if ln.strip()]
    marked = [ln for ln in lines if ln.strip().startswith(RESULT_MARKER)]
    if not marked:
        # No result line at all: the code failed to load (syntax error,
        # top-level raise, SystemExit before the runner could answer).
        return {"valueJson": None, "errorName": "LoadError", "functionMs": 0.0}
    try:
        parsed = json.loads(marked[-1].strip()[len(RESULT_MARKER):])
    except (ValueError, TypeError):
        return {"valueJson": None, "errorName": "LoadError", "functionMs": 0.0}
    if not isinstance(parsed, dict) or "error" not in parsed:
        return {"valueJson": None, "errorName": "LoadError", "functionMs": 0.0}
    ms = parsed.get("ms")
    if (
        not isinstance(ms, (int, float))
        or isinstance(ms, bool)
        or not math.isfinite(ms)
    ):
        # Python's json parser accepts Infinity/NaN literals; a forged
        # line carrying one used to make the Convex report fail and
        # void the match. Treat it as a broken result instead.
        return {"valueJson": None, "errorName": "LoadError", "functionMs": 0.0}
    value_json = parsed.get("valueJson")
    if value_json is not None and (
        not isinstance(value_json, str) or len(value_json) > VALUE_JSON_MAX
    ):
        return {
            "valueJson": None,
            "errorName": "OversizedResult",
            "functionMs": float(ms),
        }
    return {
        "valueJson": value_json,
        "errorName": sanitize_error_name(parsed.get("error")),
        "functionMs": float(ms),
    }


def report_results(payload: dict) -> bool:
    """Report gate results, retrying transient failures. Returns False
    if the report never landed: the caller then leaves the run claimed
    (the server-side lease recycles it for a fresh attempt) instead of
    voiding the match over a reporting glitch (audit C-2)."""
    for attempt in range(3):
        try:
            report(payload)
            return True
        except Exception as e:  # noqa: BLE001
            print(
                f"[executor] results report failed (attempt {attempt + 1}/3): {e}",
                flush=True,
            )
            time.sleep(2)
    return False


def execute_job(client, job: dict) -> None:
    kind = job["kind"]
    target = (
        {"kind": "match", "runId": job["runId"]}
        if kind == "match"
        else {"kind": "practice", "practiceId": job["practiceId"]}
    )
    # Generation fence: the server accepts our reports only while the
    # run's claimedAt still equals the epoch we were handed at claim
    # time. If the lease expired and the run was re-claimed, our late
    # report is ignored instead of crossing results.
    if job.get("claimEpoch") is not None:
        target["claimEpoch"] = job["claimEpoch"]
    sandbox = None
    try:
        rec: dict = {}
        sandbox = create_sandbox(client, rec)
        if rec.get("networkBlockAll") is not True:
            # Isolation is a precondition for running submitted code.
            # Fail as an arena fault; the sandbox is deleted below.
            raise RuntimeError(
                "sandbox created without network_block_all; refusing to run"
            )
        patch_sandbox_proxy(sandbox)
        results = [
            run_one_gate(sandbox, job["code"], job["functionName"], arg)
            for arg in job["inputs"]
        ]
        if report_results({**target, "sandboxId": sandbox.id, "results": results}):
            print(f"[executor] {kind} done: {len(results)} gates", flush=True)
        else:
            print(
                f"[executor] {kind}: results report never landed; "
                "leaving the run to the claim lease",
                flush=True,
            )
    except Exception as e:  # noqa: BLE001 — report as infra, keep looping
        message = f"{type(e).__name__}: {str(e)[:200]}"
        try:
            report({**target, "infraError": message})
        except Exception as report_error:  # noqa: BLE001
            print(f"[executor] infra report failed: {report_error}", flush=True)
        print(f"[executor] {kind} infra error: {message}", flush=True)
    finally:
        if sandbox is not None:
            try:
                sandbox.delete()
            except Exception as e:  # noqa: BLE001
                print(f"[executor] sandbox delete failed: {e}", flush=True)


def heartbeat() -> None:
    """Best-effort liveness post: the deployment shows live matches as
    available only while these keep arriving (see rooms.arenaStatus)."""
    try:
        http_post("/executor/heartbeat", {})
    except Exception:  # noqa: BLE001 — liveness must never kill the loop
        pass


def main() -> int:
    if not TOKEN:
        print("TG_EXECUTOR_TOKEN is not set; aborting.", file=sys.stderr)
        return 2
    if not os.environ.get("DAYTONA_API_KEY"):
        print("DAYTONA_API_KEY is not set; run via with_daytona_key.py.", file=sys.stderr)
        return 2
    client = build_client()
    print(f"[executor] polling {SITE}", flush=True)
    last_beat = 0.0
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = []
        while True:
            if time.time() - last_beat > 30:
                last_beat = time.time()
                heartbeat()
            futures = [f for f in futures if not f.done()]
            if len(futures) < 2:
                try:
                    job = claim()
                except Exception as e:  # noqa: BLE001
                    print(f"[executor] claim failed: {e}", flush=True)
                    job = None
                if job:
                    futures.append(pool.submit(execute_job, client, job))
                    continue
            time.sleep(POLL_SEC)


if __name__ == "__main__":
    raise SystemExit(main())
