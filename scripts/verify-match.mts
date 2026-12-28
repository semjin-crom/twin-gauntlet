// End-to-end verification against a deployment + live executor.
// Drives real matches over the public Convex HTTP API:
//   1. baseline match (correct code vs the reference baseline) -> draw 7-7
//   2. duel match (correct vs sort-only code) -> left wins 7-2
//   3. rematch of the duel (lanes swap; both seal the same code)
//      -> right wins 2-7
//   4. practice runs (broken code -> LoadError, correct code -> pass)
//   5. recent records list contains the finished matches
//   6. preset match (no session, one call) -> 7-2, key gate = Normal,
//      sandbox ids + runMs on the record, executor heartbeat fresh
// Run: TG_VERIFY_API=https://<deployment>.convex.cloud \
//   node --experimental-strip-types scripts/verify-match.mts

const API =
  process.env.TG_VERIFY_API ?? "https://outgoing-snail-557.convex.cloud";

async function call(kind: "mutation" | "query", path: string, args: unknown) {
  const resp = await fetch(`${API}/api/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path, args }),
  });
  const data = (await resp.json()) as {
    status: string;
    value?: unknown;
    errorMessage?: string;
  };
  if (data.status !== "success") {
    throw new Error(`${path} failed: ${data.errorMessage ?? resp.status}`);
  }
  return data.value;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitRoom(
  code: string,
  sessionId: string,
  want: string[],
  timeoutMs = 180_000,
) {
  const t0 = Date.now();
  for (;;) {
    const room = (await call("query", "rooms:getRoom", {
      code,
      sessionId,
    })) as {
      status: string;
      winner: string | null;
      left: { passed: number | null };
      right: { passed: number | null };
      rematchCode: string | null;
    } | null;
    if (room && want.includes(room.status)) return room;
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(
        `room ${code} stuck in ${room?.status} after ${timeoutMs}ms`,
      );
    }
    await sleep(1500);
  }
}

function assert(cond: boolean, label: string) {
  if (!cond) throw new Error(`ASSERT FAILED: ${label}`);
  console.log(`ok - ${label}`);
}

const GOOD_SUM = `def sum_digits(n):
    total = 0
    for ch in str(abs(n)):
        total += int(ch)
    return total
`;

const GOOD_MERGE = `def merge_intervals(intervals):
    if not intervals:
        return []
    iv = sorted([list(x) for x in intervals])
    out = [iv[0]]
    for s, e in iv[1:]:
        if s <= out[-1][1]:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return out
`;

// Sorts but never merges: passes Empty + Single only (2 of 7).
const WEAK_MERGE = `def merge_intervals(intervals):
    return sorted([list(x) for x in intervals])
`;

const BROKEN = `def sum_digits(n):
    return n +
`;

const host = `verify-host-${Date.now()}`;
const guest = `verify-guest-${Date.now()}`;

// --- 1. baseline match -------------------------------------------------------
const r1 = (await call("mutation", "rooms:createRoom", {
  sessionId: host,
  name: "Verifier",
  problemId: "sum-digits",
  mode: "baseline",
})) as { code: string };
await call("mutation", "rooms:submitCode", {
  code: r1.code,
  sessionId: host,
  codeText: GOOD_SUM,
});
const fin1 = await waitRoom(r1.code, host, ["finished", "invalid"]);
assert(fin1.status === "finished", `baseline match finished (${r1.code})`);
assert(
  fin1.left.passed === 7 && fin1.right.passed === 7,
  `baseline match is 7-7 (got ${fin1.left.passed}-${fin1.right.passed})`,
);
assert(fin1.winner === "draw", "baseline match is a draw");

// --- 2. duel match -----------------------------------------------------------
const r2 = (await call("mutation", "rooms:createRoom", {
  sessionId: host,
  name: "Verifier",
  problemId: "merge-intervals",
  mode: "duel",
})) as { code: string };
await call("mutation", "rooms:joinRoom", {
  code: r2.code,
  sessionId: guest,
  name: "Challenger",
});
await call("mutation", "rooms:submitCode", {
  code: r2.code,
  sessionId: host,
  codeText: GOOD_MERGE,
});
await call("mutation", "rooms:submitCode", {
  code: r2.code,
  sessionId: guest,
  codeText: WEAK_MERGE,
});
const fin2 = await waitRoom(r2.code, host, ["finished", "invalid"]);
assert(fin2.status === "finished", `duel match finished (${r2.code})`);
assert(
  fin2.left.passed === 7 && fin2.right.passed === 2,
  `duel match is 7-2 (got ${fin2.left.passed}-${fin2.right.passed})`,
);
assert(fin2.winner === "left", "duel winner is left");

// --- 3. rematch: lanes swap, same codes, verdict flips -----------------------
// Duel rematches swap the lanes (the guest defends the left gate this
// time). Both players seal the SAME code as in match 2; the swap alone
// must flip the carved result from 7-2 left to 2-7 right.
const r3 = (await call("mutation", "rooms:rematch", {
  code: r2.code,
  sessionId: guest,
})) as { code: string };
assert(r3.code !== r2.code, `rematch room created (${r3.code})`);
const hostView = (await call("query", "rooms:getRoom", {
  code: r3.code,
  sessionId: host,
})) as { yourSide: string | null } | null;
const guestView = (await call("query", "rooms:getRoom", {
  code: r3.code,
  sessionId: guest,
})) as { yourSide: string | null } | null;
assert(
  hostView?.yourSide === "right" && guestView?.yourSide === "left",
  `rematch swapped the lanes (host=${hostView?.yourSide}, guest=${guestView?.yourSide})`,
);
await call("mutation", "rooms:submitCode", {
  code: r3.code,
  sessionId: host,
  codeText: GOOD_MERGE,
});
await call("mutation", "rooms:submitCode", {
  code: r3.code,
  sessionId: guest,
  codeText: WEAK_MERGE,
});
const fin3 = await waitRoom(r3.code, guest, ["finished", "invalid"]);
assert(fin3.status === "finished", "rematch finished");
assert(
  fin3.left.passed === 2 && fin3.right.passed === 7,
  `rematch is 2-7 (got ${fin3.left.passed}-${fin3.right.passed})`,
);
assert(fin3.winner === "right", "rematch winner is right");

// --- 4. practice -------------------------------------------------------------
const p1 = (await call("mutation", "practice:requestPractice", {
  sessionId: host,
  problemId: "sum-digits",
  codeText: BROKEN,
})) as { id: string };
const p2 = (await call("mutation", "practice:requestPractice", {
  sessionId: host,
  problemId: "sum-digits",
  codeText: GOOD_SUM,
})) as { id: string };
async function waitPractice(id: string) {
  const t0 = Date.now();
  for (;;) {
    const p = (await call("query", "practice:getPractice", { id })) as {
      status: string;
      results: { passed: boolean; errorName: string | null }[] | null;
    };
    if (p.status === "done" || p.status === "infra_error") return p;
    if (Date.now() - t0 > 120_000) throw new Error("practice stuck");
    await sleep(1500);
  }
}
const prac1 = await waitPractice(p1.id);
assert(prac1.status === "done", "broken practice completed as a code failure");
assert(
  (prac1.results ?? []).every((r) => !r.passed && r.errorName === "LoadError"),
  "broken code reports LoadError on every practice case",
);
const prac2 = await waitPractice(p2.id);
assert(
  prac2.status === "done" &&
    (prac2.results ?? []).every((r) => r.passed),
  "correct code passes both practice cases",
);

// --- 5. records ---------------------------------------------------------------
const records = (await call("query", "rooms:listRecentRecords", {})) as {
  code: string;
}[];
const codes = records.map((r) => r.code);
assert(
  codes.includes(r1.code) && codes.includes(r2.code) && codes.includes(r3.code),
  "all three matches appear in the carved records",
);

// --- 6. preset match ------------------------------------------------------------
// One unauthenticated call, no session of our own in either lane: this
// is the judge's path. It must finish 7-2 on merge-intervals, expose
// the gate where the match turned, and carry the sandbox evidence.
const preset = (await call("mutation", "rooms:createPresetMatch", {})) as {
  code: string;
};
const finP = (await waitRoom(preset.code, "verify-spectator", [
  "finished",
  "invalid",
])) as unknown as {
  status: string;
  winner: string | null;
  mode: string;
  left: {
    passed: number | null;
    sandboxId: string | null;
    runMs: number | null;
  };
  right: {
    passed: number | null;
    sandboxId: string | null;
    runMs: number | null;
  };
  keyGate: {
    gateName: string;
    expected: unknown;
    left: { passed: boolean; valueJson: string | null };
    right: { passed: boolean; valueJson: string | null };
  } | null;
};
assert(finP.status === "finished", `preset match finished (${preset.code})`);
assert(finP.mode === "preset", "preset room carries the preset mode");
assert(
  finP.left.passed === 7 && finP.right.passed === 2,
  `preset match is 7-2 (got ${finP.left.passed}-${finP.right.passed})`,
);
assert(finP.winner === "left", "preset winner is the full merge (left)");
assert(
  finP.keyGate?.gateName === "Normal",
  `key gate is Normal (got ${finP.keyGate?.gateName})`,
);
assert(
  finP.keyGate?.left.passed === true &&
    finP.keyGate?.right.passed === false &&
    JSON.stringify(
      JSON.parse(finP.keyGate?.right.valueJson ?? "null"),
    ) ===
      JSON.stringify([
        [1, 3],
        [2, 6],
        [8, 10],
        [15, 18],
      ]),
  "key gate shows the sort-only code's unmerged output",
);
assert(
  !!finP.left.sandboxId && !!finP.right.sandboxId,
  "both lanes carry Daytona sandbox ids on the record",
);
assert(
  (finP.left.runMs ?? 0) > 0 && (finP.right.runMs ?? 0) > 0,
  "both lanes carry sandbox run times",
);
const arena = (await call("query", "rooms:arenaStatus", {})) as {
  executorUp: boolean;
  latestRecordCode: string | null;
};
assert(arena.executorUp === true, "executor heartbeat is fresh");
assert(
  arena.latestRecordCode !== null,
  "arena status names a latest carved record",
);

console.log(
  JSON.stringify(
    { baseline: r1.code, duel: r2.code, rematch: r3.code, preset: preset.code },
    null,
    2,
  ),
);
console.log("ALL VERIFICATION CHECKS PASSED");
