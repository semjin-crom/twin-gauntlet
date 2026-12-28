#!/usr/bin/env python3
"""Twin Gauntlet — Daytona feasibility spike harness.

Implements the measurement points of the project's spike procedure:
per side, with one controller-side monotonic clock —
  t0 create request sent / t1 sandbox created / t2 ready (code deployed)
  t3 execute request sent / t4 execution finished / t5 results received
  t6 cleanup start / t7 delete confirmed (sandbox absent from list)
Function time is measured inside the sandbox with time.monotonic_ns
around each call, never by subtracting cross-machine clocks.

Adapted to the Daytona Python SDK 2.20 v0 namespace (the platform the
account and API key live on). Environment notes:
- the API key arrives in DAYTONA_API_KEY (in the arena's deployment it
  is injected by a credential-vault wrapper at launch). Never print
  the value.
- the generated control-plane client ignores proxy env vars, so its
  urllib3 pool manager is replaced with a ProxyManager built from
  HTTPS_PROXY when one is set.

Usage (with DAYTONA_API_KEY in the environment):
  python spike.py single --trials 3
  ... spike.py dual --trials 3
  ... spike.py identical --trials 5
  ... spike.py scale --count 4
  ... spike.py anomaly --case loop|exception|output

Results are appended as JSONL to spike/results-<mode>.jsonl.
Every created sandbox is deleted in a finally block, and each run ends
with a leftover check: none of the created IDs may remain in list().
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor

# One fixed problem + input list for every spike condition (§3.1).
PROBLEM_ID = "spike-sum-digits-v1"
INPUTS = [[0], [7], [12345], [999999], [1000000], [42, 42], []]
EXPECTED = [0, 7, 15, 54, 1, 12, 0]

CODE_A = """
def solve(args):
    n = sum(args)
    return sum(int(d) for d in str(abs(n)))
"""

CODE_B = """
def solve(args):
    total = 0
    for a in args:
        total += a
    total = abs(total)
    s = 0
    while total:
        s += total % 10
        total //= 10
    return s
"""

RUNNER = """
import json, time
{solve_src}
_results = []
for _args in {inputs}:
    _t0 = time.monotonic_ns()
    try:
        _val = solve(list(_args))
        _err = None
    except Exception as _e:
        _val, _err = None, type(_e).__name__
    _dt = (time.monotonic_ns() - _t0) / 1e6
    _results.append({{"value": _val, "error": _err, "ms": _dt}})
print(json.dumps(_results))
"""

# Set once create has succeeded or failed with network_block_all (§2 isolation).
NETWORK_BLOCK_ALL: bool | None = None


def now() -> float:
    return time.monotonic()


def patch_proxy(api_client) -> None:
    """Route a generated (urllib3) client's pool through the VM egress proxy.

    The generated Daytona clients ignore proxy env vars; direct egress from
    this VM fails the TLS handshake, so swap in a ProxyManager built from
    HTTPS_PROXY. The proxy value itself is never printed or recorded.
    The pool carries an explicit timeout (connect 10 s, read 120 s):
    the generated clients default to no read timeout at all, so a
    platform/proxy hang could park a call's read forever. The
    timeout is installed whether or not a proxy is configured —
    with no proxy, the same Timeout is set on the client's own
    pool manager — so every Daytona call routed through this
    patch carries per-call connect/read timeouts (the executor's
    per-run time contract counts on this; the read bound sits
    far above the 20 s code-run cap, so it can only fire on a
    genuine transport hang, never on a slow gate). The timeouts
    bound each call's connect and read waits only: they are not
    a wall-clock deadline for a whole SDK operation, whose
    internal waits or retries sit outside them.
    (Final diff-confirmation audit, condition 3: the bounded claim
    used to hold only on the proxy branch.)"""
    import urllib3

    timeout = urllib3.Timeout(connect=10, read=120)
    proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    if proxy:
        api_client.rest_client.pool_manager = urllib3.ProxyManager(
            proxy,
            cert_reqs="CERT_REQUIRED",
            maxsize=250,
            timeout=timeout,
        )
    else:
        api_client.rest_client.pool_manager.connection_pool_kw[
            "timeout"
        ] = timeout


def build_client():
    """Daytona().v0 with the control-plane client routed via the VM proxy."""
    from daytona import Daytona

    client = Daytona().v0
    patch_proxy(client._api_client)
    return client


def patch_sandbox_proxy(sandbox) -> bool:
    """The toolbox client (code_run etc.) is a second generated client,
    hosted on proxy.app.daytona.io; it needs the same proxy patch.

    Returns True when the toolbox client was patched (and so
    carries the per-call timeouts, per patch_proxy). Returns
    False — with a loud stderr warning, never silently — when
    the patch could not be applied (attribute layout differs):
    the toolbox client then keeps its generated defaults, which
    carry no read timeout, so its calls carry no such timeouts.
    Callers that rely on the timeouts must treat False as a
    refusal (the executor does; see executor.open_sandbox).
    (Final diff-confirmation audit, condition 3: the failure
    used to be swallowed whole.)"""
    try:
        patch_proxy(sandbox.process._api_client.api_client)
    except Exception as e:  # noqa: BLE001 — reported, not swallowed
        print(
            "WARNING: toolbox proxy patch failed "
            f"({type(e).__name__}: {e}); this sandbox's toolbox "
            "calls are not time-bounded",
            file=sys.stderr,
        )
        return False
    return True


def create_sandbox(client, rec: dict):
    """Create one python sandbox with network_block_all=True.

    Fail-closed (changed 2026-12-28, pre-submission audit C-1): an
    earlier version fell back to an unblocked sandbox when the flag was
    rejected, and the executor never checked the outcome — a silent
    isolation failure. Now a rejected flag raises, so the caller treats
    the run as an arena (infra) failure instead of executing submitted
    code without isolation. The outcome is recorded in `rec` either
    way, and callers must verify rec["networkBlockAll"] is True."""
    global NETWORK_BLOCK_ALL
    from daytona.v0 import CreateSandboxFromSnapshotParams

    base = {"language": "python", "auto_stop_interval": 5}
    try:
        sandbox = client.create(
            CreateSandboxFromSnapshotParams(**base, network_block_all=True)
        )
    except Exception as e:  # noqa: BLE001 — recorded, then raised
        NETWORK_BLOCK_ALL = False
        rec["networkBlockAll"] = False
        rec["networkBlockAllError"] = f"{type(e).__name__}: {str(e)[:200]}"
        raise
    NETWORK_BLOCK_ALL = True
    rec["networkBlockAll"] = True
    return sandbox


def run_side(client, side: str, code: str, trial_id: str, t_ref: float | None = None,
             code_timeout: int | None = None) -> dict:
    """Create → prepare → execute → collect → delete one sandbox, timed."""
    rec: dict = {"trial": trial_id, "side": side, "problem": PROBLEM_ID}
    sandbox = None
    t0 = now()
    ref = t_ref if t_ref is not None else t0
    rec["startOffset_s"] = t0 - ref
    try:
        sandbox = create_sandbox(client, rec)
        if not patch_sandbox_proxy(sandbox):
            rec["proxyPatchFailed"] = True
        rec["sandboxId"] = sandbox.id
        rec["organizationId"] = sandbox.organization_id
        rec["cpu"] = sandbox.cpu
        rec["memory"] = sandbox.memory
        rec["disk"] = sandbox.disk
        rec["create_s"] = now() - t0  # t1 - t0

        t_prep = now()
        # Deployment = the runner (solve + harness) is sent as one code_run
        # payload; "ready" is when the sandbox reports started state.
        state = sandbox.state
        rec["state"] = str(state)
        rec["prepare_s"] = now() - t_prep  # t2 - t1 (SDK-level boundary)
        rec["readyOffset_s"] = now() - ref

        src = RUNNER.format(solve_src=code, inputs=json.dumps(INPUTS))
        t3 = now()
        rec["execWait_s"] = t3 - (t_prep + rec["prepare_s"])  # t3 - t2
        try:
            resp = sandbox.process.code_run(src, timeout=code_timeout)
            rec["execute_s"] = now() - t3  # t4 - t3
            rec["exitCode"] = resp.exit_code
            lines = [ln for ln in (resp.result or "").strip().splitlines() if ln.strip()]
            results = json.loads(lines[-1]) if lines else []
            rec["collect_s"] = 0.0  # t5 - t4: result arrives with the response
            rec["collectOffset_s"] = now() - ref
            rec["results"] = results
            rec["functionMsTotal"] = sum(r["ms"] for r in results)
            rec["passed"] = sum(
                1 for r, exp in zip(results, EXPECTED) if r["error"] is None and r["value"] == exp
            )
            rec["gates"] = len(EXPECTED)
        except Exception as e:  # noqa: BLE001 — record, still delete in finally
            rec["execute_s"] = now() - t3
            rec["collectOffset_s"] = now() - ref
            rec["execError"] = f"{type(e).__name__}: {str(e)[:300]}"
    finally:
        if sandbox is not None:
            t6 = now()
            try:
                sandbox.delete()
                rec["delete_s"] = now() - t6  # t7 - t6 (API-accepted)
                rec["deleted"] = True
            except Exception as e:  # noqa: BLE001 — record, don't hide
                rec["delete_s"] = now() - t6
                rec["deleted"] = False
                rec["deleteError"] = f"{type(e).__name__}: {e}"
    return rec


def max_overlap(intervals: list[tuple[float, float]]) -> int:
    """Largest number of [start, end] intervals open at the same instant."""
    events = []
    for s, e in intervals:
        events.append((s, 1))
        events.append((e, -1))
    events.sort(key=lambda x: (x[0], -x[1]))
    cur = best = 0
    for _, d in events:
        cur += d
        best = max(best, cur)
    return best


def run_scale(client, count: int, stamp: str) -> list[dict]:
    """§3.4: concurrent create, then concurrent execute, on `count` sandboxes."""
    records: list[dict] = []
    t_start = now()
    created: dict[int, object] = {}
    create_iv: dict[int, tuple[float, float]] = {}
    errors: dict[int, str] = {}

    def do_create(i: int):
        s = now()
        try:
            sb = create_sandbox(client, {})
            if not patch_sandbox_proxy(sb):
                errors[i] = "proxy patch failed (toolbox unbounded)"
            created[i] = sb
        except Exception as e:  # noqa: BLE001
            errors[i] = f"{type(e).__name__}: {str(e)[:200]}"
        create_iv[i] = (s - t_start, now() - t_start)

    with ThreadPoolExecutor(max_workers=count) as ex:
        list(ex.map(do_create, range(count)))

    exec_iv: dict[int, tuple[float, float]] = {}
    exec_ok: dict[int, bool] = {}
    src = RUNNER.format(solve_src=CODE_A, inputs=json.dumps(INPUTS))

    def do_exec(item):
        i, sb = item
        s = now()
        try:
            resp = sb.process.code_run(src)
            lines = [ln for ln in (resp.result or "").strip().splitlines() if ln.strip()]
            results = json.loads(lines[-1]) if lines else []
            exec_ok[i] = resp.exit_code == 0 and len(results) == len(EXPECTED)
        except Exception as e:  # noqa: BLE001
            exec_ok[i] = False
            errors[i] = f"exec: {type(e).__name__}: {str(e)[:200]}"
        exec_iv[i] = (s - t_start, now() - t_start)

    try:
        with ThreadPoolExecutor(max_workers=count) as ex:
            list(ex.map(do_exec, sorted(created.items())))
    finally:
        for i, sb in sorted(created.items()):
            rec = {
                "trial": f"{stamp}-scale{count}-{i}",
                "side": f"scale-{i}",
                "problem": PROBLEM_ID,
                "sandboxId": sb.id,
                "createWindow_s": list(create_iv.get(i, ())),
                "execWindow_s": list(exec_iv.get(i, ())),
                "execOk": exec_ok.get(i),
            }
            if i in errors:
                rec["error"] = errors[i]
            try:
                sb.delete()
                rec["deleted"] = True
            except Exception as e:  # noqa: BLE001
                rec["deleted"] = False
                rec["deleteError"] = f"{type(e).__name__}: {e}"
            records.append(rec)
    for i, err in errors.items():
        if i not in created:
            records.append({
                "trial": f"{stamp}-scale{count}-{i}",
                "side": f"scale-{i}",
                "problem": PROBLEM_ID,
                "createError": err,
            })
    records.append({
        "trial": f"{stamp}-scale{count}-summary",
        "side": "summary",
        "problem": PROBLEM_ID,
        "requested": count,
        "createSucceeded": len(created),
        "createMaxOverlap": max_overlap(list(create_iv.values())),
        "execSucceeded": sum(1 for v in exec_ok.values() if v),
        "execMaxOverlap": max_overlap(list(exec_iv.values())),
        "wall_s": now() - t_start,
    })
    return records


def emit(records: list[dict], mode: str) -> None:
    path = os.path.join(os.path.dirname(__file__), f"results-{mode}.jsonl")
    with open(path, "a", encoding="utf-8") as f:
        for r in records:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    print(json.dumps(records, ensure_ascii=False, indent=2))
    print(f"appended {len(records)} record(s) to {path}", file=sys.stderr)


def cleanup_check(client, created_ids: set[str], mode: str, stamp: str) -> dict:
    """§6: after every run, none of the created sandboxes may remain.
    list() is eventually consistent right after deletes, so poll briefly."""
    waited = 0.0
    remaining: list[str] = []
    try:
        while True:
            remaining = [s.id for s in client.list() if s.id in created_ids]
            if not remaining or waited >= 30.0:
                break
            time.sleep(3.0)
            waited += 3.0
    except Exception as e:  # noqa: BLE001
        return {"trial": f"{stamp}-cleanup", "side": "cleanup", "mode": mode,
                "checkError": f"{type(e).__name__}: {e}"}
    return {"trial": f"{stamp}-cleanup", "side": "cleanup", "mode": mode,
            "createdCount": len(created_ids), "remainingIds": remaining,
            "listLagWaited_s": waited, "clean": not remaining}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["single", "dual", "identical", "anomaly", "scale"])
    ap.add_argument("--trials", type=int, default=3)
    ap.add_argument("--case", default="exception")
    ap.add_argument("--count", type=int, default=4)
    args = ap.parse_args()

    if not os.environ.get("DAYTONA_API_KEY"):
        print("DAYTONA_API_KEY is not set; aborting before any creation.", file=sys.stderr)
        return 2

    client = build_client()
    stamp = time.strftime("%Y%m%dT%H%M%S%z")
    records: list[dict] = []
    created_ids: set[str] = set()

    def track(recs: list[dict]) -> None:
        for r in recs:
            if r.get("sandboxId"):
                created_ids.add(r["sandboxId"])
        records.extend(recs)

    if args.mode == "single":
        for i in range(args.trials):
            track([run_side(client, "left", CODE_A, f"{stamp}-s{i}")])
    elif args.mode in ("dual", "identical"):
        code_b = CODE_A if args.mode == "identical" else CODE_B
        for i in range(args.trials):
            t_start = now()
            with ThreadPoolExecutor(max_workers=2) as ex:
                fut_l = ex.submit(run_side, client, "left", CODE_A, f"{stamp}-d{i}", t_start)
                fut_r = ex.submit(run_side, client, "right", code_b, f"{stamp}-d{i}", t_start)
                left, right = fut_l.result(), fut_r.result()
            # D - R per §3.2: R = later side ready, D = both results collected.
            # Per-side phases stay separate (§3.2 forbids summing the sides).
            r_ready = max(left.get("readyOffset_s", 0), right.get("readyOffset_s", 0))
            d_collect = max(left.get("collectOffset_s", 0), right.get("collectOffset_s", 0))
            for r in (left, right):
                r["matchWall_s"] = now() - t_start
                r["settleDR_s"] = d_collect - r_ready
            track([left, right])
    elif args.mode == "scale":
        track(run_scale(client, args.count, stamp))
    elif args.mode == "anomaly":
        codes = {
            "loop": "def solve(args):\n    while True:\n        pass\n",
            "exception": "def solve(args):\n    raise ValueError('boom')\n",
            "output": "def solve(args):\n    print('x' * 200000)\n    return 0\n",
        }
        timeout = 20 if args.case == "loop" else None
        try:
            track([run_side(client, "left", codes[args.case],
                            f"{stamp}-a-{args.case}", code_timeout=timeout)])
        except Exception as e:  # noqa: BLE001 — anomaly paths may raise; record it
            records.append({"trial": f"{stamp}-a-{args.case}", "side": "left",
                            "problem": PROBLEM_ID, "case": args.case,
                            "raised": f"{type(e).__name__}: {str(e)[:300]}"})

    records.append(cleanup_check(client, created_ids, args.mode, stamp))
    emit(records, args.mode)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
