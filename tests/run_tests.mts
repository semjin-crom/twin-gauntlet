// Unit tests for the pure match logic (convex/logic.ts) and the
// problem definitions (convex/problems.ts). Run with `npm test`
// (node --experimental-strip-types, the Week 3 pattern).

import assert from "node:assert/strict";
import {
  canonicalJson,
  computeWinner,
  makeRoomCode,
  sanitizeName,
  valuesEqual,
} from "../convex/logic.ts";
import {
  PROBLEMS,
  PRESET_MATCH,
  getProblem,
  publicProblem,
} from "../convex/problems.ts";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`ok ${passed} - ${name}`);
}

// --- valuesEqual / canonicalJson -------------------------------------------
check("numbers and booleans compare by value", () => {
  assert.equal(valuesEqual(15, 15), true);
  assert.equal(valuesEqual(true, true), true);
  assert.equal(valuesEqual(true, false), false);
  assert.equal(valuesEqual(1, "1"), false);
});

check("arrays compare element-wise and by order", () => {
  assert.equal(valuesEqual([[1, 6], [8, 10]], [[1, 6], [8, 10]]), true);
  assert.equal(valuesEqual([[1, 6], [8, 10]], [[8, 10], [1, 6]]), false);
  assert.equal(valuesEqual([], []), true);
  assert.equal(valuesEqual([1, 2], [1, 2, 3]), false);
});

check("objects compare regardless of key order", () => {
  assert.equal(valuesEqual({ a: 1, b: [2] }, { b: [2], a: 1 }), true);
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

// --- computeWinner -----------------------------------------------------------
check("winner is decided by passed gates only", () => {
  assert.equal(computeWinner(7, 4), "left");
  assert.equal(computeWinner(3, 6), "right");
  assert.equal(computeWinner(5, 5), "draw");
  assert.equal(computeWinner(0, 0), "draw");
});

// --- makeRoomCode ------------------------------------------------------------
check("room codes are 4 unambiguous characters", () => {
  for (let i = 0; i < 200; i++) {
    const code = makeRoomCode();
    assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/);
  }
});

// --- sanitizeName ------------------------------------------------------------
check("names are trimmed, collapsed and capped", () => {
  assert.equal(sanitizeName("  Rin   the  Bold "), "Rin the Bold");
  assert.equal(sanitizeName(""), "Challenger");
  assert.equal(sanitizeName("x".repeat(40)).length, 24);
});

// --- problems ----------------------------------------------------------------
check("there are three problems with seven gates each", () => {
  assert.equal(PROBLEMS.length, 3);
  for (const p of PROBLEMS) {
    assert.equal(p.gates.length, 7, p.id);
    assert.equal(p.practiceCases.length, 2, p.id);
    assert.ok(p.baselineCode.includes(`def ${p.functionName}`), p.id);
  }
});

check("gate names are unique per problem", () => {
  for (const p of PROBLEMS) {
    const names = p.gates.map((g) => g.name);
    assert.equal(new Set(names).size, names.length, p.id);
  }
});

check("public problem view never carries gate inputs/expected or baseline", () => {
  for (const p of PROBLEMS) {
    const pub = publicProblem(p) as unknown as Record<string, unknown>;
    assert.equal("gates" in pub, false, p.id);
    assert.equal("baselineCode" in pub, false, p.id);
    // Practice cases expose their expectations on purpose (they are
    // public); the match gates must not be reconstructible from the
    // public view: it carries gate *names* only, while inputs and
    // expected values stay on the trusted side during a match.
    assert.deepEqual(pub.gateNames, p.gates.map((g) => g.name));
  }
});

check("getProblem resolves ids and rejects unknown ones", () => {
  assert.equal(getProblem("sum-digits")?.functionName, "sum_digits");
  assert.equal(getProblem("nope"), null);
});

check("the preset match is a real, parting pair on merge-intervals", () => {
  const problem = getProblem(PRESET_MATCH.problemId);
  assert.ok(problem);
  assert.equal(problem.id, "merge-intervals");
  // The left lane is the problem's own reference implementation; the
  // right lane must be a different, weaker code (sort only), so the
  // preset match is decided by the gates, not by construction.
  assert.ok(PRESET_MATCH.rightCode.includes("sorted("));
  assert.notEqual(PRESET_MATCH.rightCode, problem.baselineCode);
  assert.ok(PRESET_MATCH.leftName.length > 0);
  assert.ok(PRESET_MATCH.rightName.length > 0);
});

console.log(`\n${passed} tests passed`);
