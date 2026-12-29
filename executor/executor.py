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
import threading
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


def report(payload: dict) -> dict:
    return http_post("/executor/report", payload)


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
    """True only for the platform's own execution-timeout shape.

    Measured live (2026-12-29 probe): when a code_run exceeds its
    timeout, the toolbox client raises ApiException with
    status == 408 and a body carrying "code":
    "PROCESS_EXECUTION_TIMEOUT" (the exception's own string form
    opens with "(408)"). The matcher is a heuristic keyed on
    those measured marks — the status attribute (an exact
    comparison), the "(408)" at the very start of the
    exception's own string form (an anchored prefix), or the
    daemon's error code (a case-insensitive substring test
    over the exception's full rendered text, NOT a comparison
    of a structured field: an unrelated error that merely
    quotes the code string would match that branch too) — and
    NOT on the loose substrings the
    first version used ("408" anywhere, "timeout" anywhere),
    nor on "(408)" appearing anywhere later in the text: a
    nested message that merely quoted those bytes could
    otherwise be misread as a gate timeout and scored against
    the code (diff-confirm audit, Minor; the anchor itself per
    the final diff-confirmation audit, item 3). A client-side
    transport hang (urllib3's ReadTimeoutError — no status, no
    "(408)") is an arena-side transport failure, not the
    platform reporting that the gate ran long. Classification
    order also matters: run_one_gate tests the sandbox-gone
    shapes BEFORE this matcher, so a disappearance wins any
    overlap."""
    if str(getattr(e, "status", "")) == "408":
        return True
    return str(e).startswith("(408)") or "process_execution_timeout" in str(
        e
    ).lower()


class SandboxGoneError(Exception):
    """The sandbox for this run ceased to exist mid-flight (deleted,
    stopped, OOM-killed). Raised out of run_one_gate; execute_job
    does NOT blame the code — the error's shape says the sandbox
    is gone, not who made it gone, and this worker never scores a
    disappearance against the code. execute_job retries the gate
    once in a fresh sandbox (one absorbed disappearance per run;
    the cap at MAX_GONE_RETRIES_PER_RUN is a cost bound, not a
    lease bound — see the note there): if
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
    voided matches; a void is never a win, and the void stands
    on the room's record while the room stands — running the
    match again in the same room (the retry the arena offers for
    an arena-fault void) clears the old runs and the void with
    them, a rematch instead starts a new room and keeps this
    room's verdict and runs (it only records the new room's id
    here), and voided matches never join the
    public record list. (final audit C-2 (b); retry rule per
    the diff audit's conditions, unattributable-loss rule per
    the final-confirmation audit's late-arriving review.)"""


# The claim-lease time contract (convex/executor.ts:
# CLAIM_LEASE_MS = 240 s). The first retry design let a run's
# worst case run past the lease: the run was re-claimed under a
# new epoch, the in-flight report was fenced off as stale, and
# the sweep eventually voided the match (the final-confirmation
# audit's lease regression). Capping retries fixed the call
# COUNT, but a count is not a wall clock — sandbox creation had
# no deadline, the report's own retries (3 attempts x the 30 s
# HTTP timeout) sat outside the arithmetic, and a composite
# pathology (repeated full-timeout hangs) could still push
# claim -> settlement past 240 s (diff-confirm audit, item 1).
# The contract is therefore enforced by lease RENEWAL, not by
# squeezing every phase into 240 s:
#   - While a run executes, a LeaseKeeper thread renews the
#     claim every RENEW_INTERVAL_SEC under the epoch it was
#     handed; the server extends leaseExpiresAt and reclaims a
#     run only when renewals stop. A live worker's epoch stays
#     valid however slow the phases are, so its settlement —
#     results or infra — is accepted whenever it lands, and a
#     healthy run is never re-claimed out from under it.
#   - A worker that dies outright stops renewing; the run
#     becomes reclaimable within one lease of the last renewal,
#     and the next claim recycles it for a fresh attempt. The
#     hourly sweep's 30-minute backstop sits above all of this
#     (the hard cap below keeps any single attempt far under
#     it).
#   - Individual calls carry timeouts, so a single call's
#     connect/read waits cannot hang forever: Convex calls
#     carry httpx's 30 s timeout, Daytona calls carry the pool
#     timeouts set in spike.patch_proxy (connect 10 s, read
#     120 s — installed whether or not a proxy is configured,
#     and a sandbox whose toolbox client cannot be given those
#     timeouts is refused rather than run without them), and
#     the report retries at most 3 times. Those timeouts bound
#     each call's waits, not a whole operation: waits or
#     retries inside the SDK sit outside them, and no Daytona
#     operation is guaranteed to return within a fixed
#     wall-clock time — the renewal above and the hard cap
#     below are what bound a run as a whole. execute_job
#     hard-caps a run at RUN_HARD_CAP_SEC — past it the worker
#     stops renewing and settles the run as an arena fault
#     instead of holding the claim. The cap is checked at gate
#     boundaries, so a gate or report already in flight when
#     the budget runs out can still land, and can settle only
#     while the run's state and claim epoch are still valid
#     and the report itself succeeds: a run can settle
#     normally just past the cap on those conditions. The
#     same-gate retry after a disappearance is wider still:
#     it starts from inside the
#     gate loop (fresh sandbox, same gate, then the report)
#     without a fresh budget check, so it can begin just past
#     the cap and run to settlement — which counts only while
#     the run's state and epoch are still valid.
# The retry cap below is a cost bound, not a lease bound: one
# absorbed disappearance keeps a run's honest worst case at
# 8 code_runs (160 s at the 20 s cap) + 2 creations, and keeps
# disappearance handling from masking a persistent platform
# fault behind endless retries. A second disappearance anywhere
# in the run is reported as an arena fault (see
# SandboxGoneError), never guessed at.
MAX_GONE_RETRIES_PER_RUN = 1

# Lease renewal cadence and the per-run hard cap (see the time
# contract above). 30 s against a 240 s lease tolerates several
# consecutive failed renewals before the lease could lapse;
# 600 s is ~4x the honest worst case (~165 s of execution plus
# the report's retries), far under the sweep's 30-minute
# backstop.
RENEW_INTERVAL_SEC = 30
RUN_HARD_CAP_SEC = 600


def is_sandbox_gone_error(e: Exception) -> bool:
    """True when a code_run failure says the sandbox itself is gone.

    Measured shapes (live probes over the executor's own
    proxy-patched path, 2026-12-28 and re-probed 2026-12-29 with
    exception type / status / body recorded):
      - deleted sandbox, deletion landed between gates:
        NotFoundException, status 404, body code SANDBOX_NOT_FOUND
        (one serving path) or code NOT_FOUND with the message
        "sandbox ... not found (it has been deleted)" (the
        toolbox path) — both are the platform saying the sandbox
        does not exist;
      - stopped sandbox: BadRequestException, status 400, body
        code SANDBOX_NOT_RUNNING;
      - deleted from outside WHILE a code_run is in flight:
        ServiceException, status 502, "Bad Gateway" — no error
        code, the backend simply being gone mid-request (the
        same physical event produced the 404 shape when the
        deletion landed between gates and the 502 shape when it
        landed mid-request).
    The matcher is a heuristic over the exception's rendered
    text, keyed on those measured shapes and nothing wider:
    the two SANDBOX_* error-code strings (substring tests over
    the full text, not comparisons of a structured code
    field), on a platform-shaped
    exception (one carrying an HTTP status, as every Daytona API
    exception does — a bare code string quoted by some other
    error does not match); a NotFoundException whose text ties
    the not-found to a sandbox; and the Bad Gateway text ONLY
    together with the measured exception type
    (ServiceException) or status (502) — bare "bad gateway" text
    in any other exception no longer matches (the diff-confirm
    audit noted the text-only branch was broader than the
    measured shapes). The matcher never keys on a type name
    alone for the 404 family either, so a generic 404 from
    elsewhere in the stack cannot be mistaken for a vanished
    sandbox. In this call site (code_run only) a matching 502
    means the sandbox's backend was unreachable; a transient
    proxy failure of any other origin is indistinguishable from
    it here, and the retry is the right response to both. This
    matcher only decides that the gate earns the run's one
    fresh-sandbox retry (see SandboxGoneError); it never decides
    blame. Everything that does not match — auth, rate limits,
    other 5xx, transport failures — stays an infra error: the
    arena, not the code, failed."""
    lowered = f"{type(e).__name__}: {e}".lower()
    # Platform-shaped means exactly what the docstring above says:
    # the exception carries an HTTP status. An earlier version also
    # accepted any exception from a daytona module; that branch was
    # wider than the documented rule and is gone (final
    # diff-confirmation audit, item 3). Every measured shape
    # carries a status, so nothing measured is lost.
    platform_shaped = getattr(e, "status", None) is not None
    if platform_shaped and (
        "sandbox_not_found" in lowered or "sandbox_not_running" in lowered
    ):
        return True
    if (
        type(e).__name__ == "NotFoundException"
        and "sandbox" in lowered
        and ("not_found" in lowered or "not found" in lowered)
    ):
        return True
    if "bad gateway" in lowered and (
        type(e).__name__ == "ServiceException"
        or str(getattr(e, "status", "")) == "502"
    ):
        return True
    return False


def open_sandbox(client):
    """Create a sandbox and refuse it unless the network block is in
    place: isolation is a precondition for running submitted code.
    A refusal raises (an arena fault); the caller deletes the
    sandbox. Used for the initial sandbox and for the one
    fresh-sandbox retry after a sandbox-gone failure.

    The sandbox is likewise refused when its toolbox client could
    not be proxy-patched: unpatched, its calls carry none of
    the per-call connect/read timeouts the per-run time contract
    counts on (final diff-confirmation audit, condition 3 — the
    patch failure used to be swallowed inside
    spike.patch_sandbox_proxy)."""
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
    if not patch_sandbox_proxy(sandbox):
        try:
            sandbox.delete()
        except Exception:  # noqa: BLE001 — refusal stands either way
            pass
        raise RuntimeError(
            "toolbox client could not be time-bounded; refusing to run"
        )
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
        # Gone is tested BEFORE timeout: a disappearance whose
        # text happens to carry timeout-looking bytes must be
        # treated as a disappearance (never scored), not as a
        # gate timeout scored against the code (diff-confirm
        # audit, Minor). With the tightened matchers the overlap
        # is already minimal; the order makes the priority
        # structural rather than incidental.
        if is_sandbox_gone_error(e):
            raise SandboxGoneError(str(e)[:200]) from e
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
    voiding the match over a reporting glitch (audit C-2). A report
    the server answered but fenced off as stale ({ignored: true})
    also counts as not landed — the HTTP route surfaces the
    mutation's verdict precisely so this worker's "done" is never
    mistaken for settlement (the final audit's standing Minor);
    retrying cannot change a fence's answer, so it returns at once."""
    for attempt in range(3):
        try:
            data = report(payload)
        except Exception as e:  # noqa: BLE001
            print(
                f"[executor] results report failed (attempt {attempt + 1}/3): {e}",
                flush=True,
            )
            time.sleep(2)
            continue
        if isinstance(data, dict) and data.get("ignored"):
            print(
                "[executor] results report fenced off as stale "
                "(ignored); the run belongs to a newer claim",
                flush=True,
            )
            return False
        return True
    return False


# Monotonic clock, aliased so the time-contract tests can drive a
# fake clock through a run without waiting real seconds.
_monotonic = time.monotonic


class LeaseKeeper(threading.Thread):
    """Renews the claim lease while a run executes (see the time
    contract above MAX_GONE_RETRIES_PER_RUN). Renewals carry the
    claim epoch; the server extends the lease only while the run
    is still claimed under that epoch. If the server refuses —
    the lease lapsed and the run was re-claimed — `lost` is set
    and execute_job abandons the run quietly: its reports would
    be fenced anyway, and the new claimant owns the run now. A
    transient renewal failure is NOT a loss: the 240 s lease
    absorbs several missed renewals, so the keeper simply tries
    again next interval. The keeper stops renewing once the run
    passes RUN_HARD_CAP_SEC; execute_job settles the run as an
    arena fault at the next gate boundary instead of starting
    another gate. (The cap is a gate-boundary check, not an
    interrupt: a settlement already in flight when the budget
    runs out can still land, but it settles only if the
    generation fence still admits it — if it lands after the
    final renewal's lease has lapsed, the fence keeps it
    from crossing a newer claim's results and the settlement
    is dropped instead. The same-gate retry
    after a disappearance is not a new gate start through that
    check either: it begins inside the gate loop without a
    fresh budget check and can straddle the cap the same way.)"""

    def __init__(self, target: dict):
        super().__init__(daemon=True)
        self._target = target
        self._stopped = threading.Event()
        self.lost = threading.Event()
        self._started_at = _monotonic()

    def elapsed(self) -> float:
        return _monotonic() - self._started_at

    def stop(self) -> None:
        self._stopped.set()

    def run(self) -> None:
        while not self._stopped.wait(RENEW_INTERVAL_SEC):
            if self.elapsed() > RUN_HARD_CAP_SEC:
                return
            try:
                data = http_post("/executor/renew", dict(self._target))
            except Exception:  # noqa: BLE001 — transient; retry next interval
                continue
            if not (isinstance(data, dict) and data.get("renewed")):
                self.lost.set()
                return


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
    # Time contract: while this job runs, a keeper renews the claim
    # lease under our epoch, so a slow-but-healthy run is never
    # re-claimed and its settlement is accepted whenever it lands.
    keeper = None
    if job.get("claimEpoch") is not None:
        keeper = LeaseKeeper(target)
        keeper.start()
    sandbox = None
    try:
        sandbox = open_sandbox(client)
        results = []
        gone_retries = 0
        for arg in job["inputs"]:
            if keeper is not None:
                if keeper.lost.is_set():
                    print(
                        f"[executor] {kind}: claim lease lost mid-run; "
                        "abandoning the run to its new claimant",
                        flush=True,
                    )
                    return
                if keeper.elapsed() > RUN_HARD_CAP_SEC:
                    raise RuntimeError(
                        "run exceeded the arena's per-run execution "
                        "budget; settling as an arena fault"
                    )
            try:
                results.append(
                    run_one_gate(sandbox, job["code"], job["functionName"], arg)
                )
            except SandboxGoneError as gone:
                # The error says the sandbox is gone, not who made
                # it gone, so the disappearance itself is never
                # scored. The run may absorb ONE disappearance
                # (MAX_GONE_RETRIES_PER_RUN — a cost bound, not a
                # lease bound; see the contract note at the
                # constant): retry this gate in a fresh sandbox.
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
        if keeper is not None and keeper.lost.is_set():
            print(
                f"[executor] {kind}: claim lease lost before the "
                "report; abandoning the run to its new claimant",
                flush=True,
            )
            return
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
        if keeper is not None:
            keeper.stop()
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
