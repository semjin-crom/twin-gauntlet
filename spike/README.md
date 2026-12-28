# spike/ — shared Daytona client + feasibility harness

`spike.py` holds the Daytona client helpers the arena executor
imports:

- `build_client()` — a Daytona v0 client (the generated SDK clients
  ignore proxy environment variables, so the pool managers are
  routed through `HTTPS_PROXY` when one is set).
- `create_sandbox(client, rec)` — creates one Python sandbox with
  `network_block_all=True` and a 5-minute auto-stop. It is
  **fail-closed**: if the platform ever refused the network block,
  the call raises instead of falling back to an unblocked sandbox,
  and the outcome is recorded in `rec` for the caller to verify.
- `patch_sandbox_proxy(sandbox)` — the same proxy routing for the
  sandbox's toolbox client.

The executor (`../executor/executor.py`) adds its own check on top:
it refuses to run submitted code unless the creation record confirms
the network block was applied.

The rest of the file is the feasibility-spike harness the arena was
designed from (modes: `single`, `dual`, `identical`, `scale`,
`anomaly`). It measured sandbox creation / execution / deletion
times and, most importantly, the noise floor of in-sandbox timing —
identical code on both sides differed by as much as genuine skill
gaps, which is why match verdicts are decided by gates passed only
and never by speed. The harness needs a Daytona API key in the
environment (`DAYTONA_API_KEY`) and appends results to
`results-<mode>.jsonl`.
