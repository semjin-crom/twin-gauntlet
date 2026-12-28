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
  TG_CONVEX_SITE     Convex site URL (default: the production deployment)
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

SITE = os.environ.get("TG_CONVEX_SITE", "https://next-leopard-636.convex.site")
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


def utf8_safe(text: str) -> str:
    """Return `text` with anything UTF-8 cannot encode replaced.

    A forged result line can carry lone UTF-16 surrogates (the JSON
    escape "\\ud800") inside its string fields. Python strings hold
    those fine, but this worker's report transport encodes JSON as
    UTF-8 (httpx, ensure_ascii=False) and raises UnicodeEncodeError:
    one poisoned field used to fail every report attempt, leave the
    run claimed, and let the sweep void the match as an arena fault
    (diff audit C-2 (a), sibling path). Replacing the unencodable
    code points keeps the report landable — the value is garbage
    either way and simply loses its gate."""
    return text.encode("utf-8", errors="replace").decode(
        "utf-8", errors="replace"
    )


def _payload_utf8_safe(value):
    """Deep-apply utf8_safe to every string in a report payload, so
    no field — result fields today, anything added tomorrow — can
    break the report's encoding and strand a run."""
    if isinstance(value, str):
        return utf8_safe(value)
    if isinstance(value, dict):
        return {
            utf8_safe(k) if isinstance(k, str) else k: _payload_utf8_safe(v)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [_payload_utf8_safe(v) for v in value]
    return value


def http_post(path: str, payload: dict) -> dict:
    resp = _http.post(
        SITE + path,
        json=_payload_utf8_safe(payload),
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
    try:
        name = str(name)[:ERROR_NAME_MAX]
    except (RecursionError, ValueError):
        # A forged result line can carry a pathologically nested
        # "error" value whose repr itself blows the stack; that is a
        # broken result line, not an arena fault (audit C-2 (a)).
        return None
    try:
        name.encode("utf-8")
    except UnicodeEncodeError:
        # A name that UTF-8 cannot represent at all (lone surrogates
        # from a forged line's "error" field) is not a name; the
        # caller treats an unrepresentable error value as a broken
        # result line (diff audit C-2 (a), sibling path). The report
        # transport additionally sanitizes every payload string, so
        # this is defence in depth, not the only barrier.
        return None
    if name in RESERVED_ERROR_NAMES:
        return f"{name} (in code)"
    return name


def is_timeout_error(e: Exception) -> bool:
    text = f"{type(e).__name__}: {e}"
    return "408" in text or "timeout" in text.lower()


class SandboxGoneError(Exception):
    """The sandbox for this run ceased to exist mid-flight (deleted,
    stopped, OOM-killed). Raised out of run_one_gate; execute_job
    does NOT blame the code — the error's shape says the sandbox
    is gone, not who made it gone, and this worker never scores a
    disappearance against the code. execute_job retries the gate
    once in a fresh sandbox (one absorbed disappearance per run;
    see MAX_GONE_RETRIES_PER_RUN for the lease arithmetic): if
    the retry runs, the first loss is treated as the platform's
    transient and the match continues on the fresh sandbox. If
    the fresh sandbox dies the same way on the same gate, or a
    second disappearance happens later in the same run, the cause
    is unattributable from anything the worker can observe, so
    the run is reported as an arena fault: the match is voided,
    the codes stay sealed, nobody loses. That is an adopted rule,
    not an observation of cause — the retry observes recurrence,
    nothing more. Known limit, stated rather than hidden: a code
    that could reliably make two sandboxes vanish could force
    voided matches; a void is never a win, and voids are on the
    record. (final audit C-2 (b); retry rule per the diff audit's
    conditions, unattributable-loss rule per the final-
    confirmation audit's late-arriving review.)"""


# Claim-lease budget (convex/executor.ts: CLAIM_LEASE_MS = 240 s).
# A run's worst case must stay inside the lease: past it, the run
# is re-claimed under a new epoch, the in-flight report is fenced
# off as stale, and the sweep eventually voids the match — the
# lease regression the final-confirmation audit found in the first
# retry design, where every gate could retry and the worst case
# ran past the lease. The arithmetic with one absorbed
# disappearance per run:
#   code_runs per run <= 7 gates + 1 retry = 8, at the 20 s cap
#     -> at most 160 s of execution;
#   sandbox creations <= 2 (initial + one replacement), measured
#     ~1.5 s each — even at ten times that, the total stays
#     ~190 s, inside the 240 s lease with the report's own
#     retries still to spare in practice.
# So one absorbed disappearance per run is all the lease affords.
# A second disappearance anywhere in the run is reported as an
# arena fault (see SandboxGoneError), never guessed at.
MAX_GONE_RETRIES_PER_RUN = 1


def is_sandbox_gone_error(e: Exception) -> bool:
    """True when a code_run failure says the sandbox itself is gone.

    Measured shapes (2026-12-28, live probes over the executor's
    own proxy-patched path): a deleted sandbox makes code_run
    raise NotFoundException whose text carries Daytona error code
    SANDBOX_NOT_FOUND; a stopped one raises BadRequestException
    carrying SANDBOX_NOT_RUNNING; and a sandbox deleted from
    outside WHILE a code_run is in flight makes the toolbox
    proxy answer ServiceException (502) Bad Gateway — no error
    code, the backend simply being gone mid-request (measured
    in the final-confirmation follow-up's live deletion tests:
    the same physical event produced the 404 shape when the
    deletion landed between gates and the 502 shape when it
    landed mid-request). The matcher keys on those measured
    shapes — the two error-code strings, plus the 502 Bad
    Gateway text, which in this call site (code_run only) means
    the sandbox's backend was unreachable; a transient proxy
    failure of any other origin is indistinguishable from it
    here, and the retry is the right response to both. The
    matcher does NOT key on the exception type name alone, so a
    generic 404 from anywhere else in the stack can never be
    mistaken for a vanished sandbox (the diff audit's review
    noted the type-name branch was broader than the measured
    shapes). This matcher only decides that the gate earns the
    run's one fresh-sandbox retry (see SandboxGoneError); it
    never decides blame. Everything that does not match — auth,
    rate limits, other 5xx, transport failures — stays an infra
    error: the arena, not the code, failed."""
    lowered = f"{type(e).__name__}: {e}".lower()
    return (
        "sandbox_not_found" in lowered
        or "sandbox_not_running" in lowered
        or "bad gateway" in lowered
    )


def open_sandbox(client):
    """Create a sandbox and refuse it unless the network block is in
    place: isolation is a precondition for running submitted code.
    A refusal raises (an arena fault); the caller deletes the
    sandbox. Used for the initial sandbox and for the one
    fresh-sandbox retry after a sandbox-gone failure."""
    rec: dict = {}
    sandbox = create_sandbox(client, rec)
    if rec.get("networkBlockAll") is not True:
        try:
            sandbox.delete()
        except Exception:  # noqa: BLE001 — refusal stands either way
            pass
        raise RuntimeError(
            "sandbox created without network_block_all; refusing to run"
        )
    patch_sandbox_proxy(sandbox)
    return sandbox


# A gate's function time is measured inside the sandbox around the
# call itself, so it can never legitimately reach the code_run budget
# (the whole run, loading included, dies at that budget). Anything
# outside [0, MS_MAX_MS] on a result line is a forged or broken line,
# not a timing.
MS_MAX_MS = CODE_RUN_TIMEOUT_SEC * 1000


def validated_ms(value) -> float | None:
    """Return `value` as a plausible function time, or None.

    Exception-safe by construction (final audit C-2 (a)): a forged
    marker line carrying a 10**400-class JSON integer used to reach
    math.isfinite / float() outside any guard and raise OverflowError
    in the validation itself, which execute_job's catch then reported
    as an arena fault — the code could void its own losing match.
    Huge ints, non-finite floats, negatives and over-budget values
    are all rejected here without raising."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        ms = float(value)
    except (OverflowError, ValueError):
        return None
    if not math.isfinite(ms) or ms < 0 or ms > MS_MAX_MS:
        return None
    return ms


def run_one_gate(sandbox, code: str, function_name: str, arg) -> dict:
    """One code_run for one gate. Code-side failures come back in-band
    or are converted here; only API-level problems raise (timeout is
    converted to a gate failure, a vanished sandbox raises
    SandboxGoneError, everything else propagates as an infra error).

    The result is read from the LAST stdout line carrying
    RESULT_MARKER — never from an unmarked line, so a bare JSON line
    printed by the submitted code (with or without a following
    sys.exit) is ignored. Every field of the marked line is validated
    before it is reported: an implausible `ms` or an oversized
    `valueJson` makes the gate a code-side failure, not a poisoned
    report (audit C-2). The validation itself never raises: parsing
    is guarded against RecursionError (deeply nested forged JSON) and
    the timing goes through validated_ms, so a hostile line cannot
    crash its way into an arena fault (final audit C-2 (a)). String
    fields are also checked for UTF-8 encodability — a lone surrogate
    in `error` or `valueJson` makes the line a LoadError here, and
    the report transport sanitizes payloads as a second barrier —
    so no field of a forged line can break the report itself and
    strand the run into an infra void (diff audit C-2 (a))."""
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
        if is_sandbox_gone_error(e):
            raise SandboxGoneError(str(e)[:200]) from e
        raise
    lines = [ln for ln in (resp.result or "").splitlines() if ln.strip()]
    marked = [ln for ln in lines if ln.strip().startswith(RESULT_MARKER)]
    if not marked:
        # No result line at all: the code failed to load (syntax error,
        # top-level raise, SystemExit before the runner could answer).
        return {"valueJson": None, "errorName": "LoadError", "functionMs": 0.0}
    try:
        parsed = json.loads(marked[-1].strip()[len(RESULT_MARKER):])
    except (ValueError, TypeError, RecursionError, OverflowError):
        return {"valueJson": None, "errorName": "LoadError", "functionMs": 0.0}
    if not isinstance(parsed, dict) or "error" not in parsed:
        return {"valueJson": None, "errorName": "LoadError", "functionMs": 0.0}
    ms = validated_ms(parsed.get("ms"))
    if ms is None:
        # Python's json parser accepts Infinity/NaN literals and
        # arbitrary-precision integers; a forged line carrying one
        # used to make the Convex report fail (or crash validation)
        # and void the match. Treat it as a broken result instead.
        return {"valueJson": None, "errorName": "LoadError", "functionMs": 0.0}
    raw_error = parsed.get("error")
    error_name = sanitize_error_name(raw_error)
    if raw_error and error_name is None:
        # The line claims an error whose name cannot even be
        # represented (lone surrogates, pathological nesting): the
        # line is broken, not a result. Fail the gate as LoadError
        # instead of letting the value anywhere near the report
        # (diff audit C-2 (a), sibling path).
        return {"valueJson": None, "errorName": "LoadError", "functionMs": 0.0}
    value_json = parsed.get("valueJson")
    if isinstance(value_json, str):
        try:
            value_json.encode("utf-8")
        except UnicodeEncodeError:
            # A genuine runner line is pure ASCII (json.dumps with
            # ensure_ascii); a valueJson that UTF-8 cannot encode
            # did not come from the runner. Broken line, same as
            # above — never a poisoned report.
            return {
                "valueJson": None,
                "errorName": "LoadError",
                "functionMs": 0.0,
            }
    if value_json is not None and (
        not isinstance(value_json, str) or len(value_json) > VALUE_JSON_MAX
    ):
        return {
            "valueJson": None,
            "errorName": "OversizedResult",
            "functionMs": ms,
        }
    return {
        "valueJson": value_json,
        "errorName": error_name,
        "functionMs": ms,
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
        sandbox = open_sandbox(client)
        results = []
        gone_retries = 0
        for arg in job["inputs"]:
            try:
                results.append(
                    run_one_gate(sandbox, job["code"], job["functionName"], arg)
                )
            except SandboxGoneError as gone:
                # The error says the sandbox is gone, not who made
                # it gone, so the disappearance itself is never
                # scored. The run may absorb ONE disappearance
                # (MAX_GONE_RETRIES_PER_RUN — all the claim lease
                # affords): retry this gate in a fresh sandbox.
                # If the retry runs, the first loss is treated as
                # the platform's transient and the match continues
                # on the fresh sandbox. If the fresh sandbox dies
                # the same way on the same gate, or the run has
                # already absorbed its one disappearance, the
                # cause is unattributable from anything observable
                # here: raise out to the infra report below, which
                # voids the match with the codes still sealed
                # (SandboxGoneError carries the rule and its
                # known limit).
                if gone_retries >= MAX_GONE_RETRIES_PER_RUN:
                    raise SandboxGoneError(
                        "sandbox vanished again in the same run and "
                        "the run's one retry is already spent; the "
                        "cause is unattributable — arena fault"
                    ) from gone
                gone_retries += 1
                print(
                    f"[executor] {kind}: sandbox vanished mid-run ({gone}); "
                    "retrying the gate once in a fresh sandbox",
                    flush=True,
                )
                fresh = open_sandbox(client)
                dead, sandbox = sandbox, fresh
                try:
                    dead.delete()
                except Exception:  # noqa: BLE001 — it is gone already
                    pass
                try:
                    results.append(
                        run_one_gate(
                            sandbox, job["code"], job["functionName"], arg
                        )
                    )
                except SandboxGoneError as gone_again:
                    raise SandboxGoneError(
                        "fresh sandbox vanished the same way on the "
                        "same gate's retry; the cause is "
                        "unattributable — arena fault"
                    ) from gone_again
                print(
                    f"[executor] {kind}: retry ran; treating the "
                    "first loss as a platform transient",
                    flush=True,
                )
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
