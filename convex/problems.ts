// Problem definitions — the trusted side of the wall.
//
// What crosses the wall, precisely (the wording matters; see the
// pre-submission audit, Major-3): gate *inputs* are the function's
// arguments, so they are handed to the executor and into the sandbox —
// submitted code cannot run without them. Gate *expected values* never
// leave this side while a match is live: the executor never sees them
// and they never enter a sandbox. The executor returns raw values; the
// trusted side compares them against `expected` in convex/executor.ts.
// The browser is shown gate names only until the record is carved —
// after the verdict, getRoom includes the expected value of the single
// gate where the match turned, as part of the public record. (This
// file ships in the public repo, so the gate
// set is public as source; the arena's claim is about what the live
// system discloses and when, not about the source being secret.)
//
// Expected values were produced by running the reference implementations
// below (the baseline codes) and verified on 2026-12-28.

export interface GateDef {
  name: string;
  input: unknown;
  expected: unknown;
}

export interface ProblemDef {
  id: string;
  title: string;
  functionName: string;
  signature: string;
  statement: string;
  sampleInput: unknown;
  sampleOutput: unknown;
  /** Public practice cases (inputs and expectations are both public). */
  practiceCases: { input: unknown; expected: unknown }[];
  gates: GateDef[];
  baselineCode: string;
  testVersion: string;
}

export const LIMITS = {
  codeRunTimeoutSec: 20,
  sandbox: "1 vCPU / 1 GiB / 3 GiB, network blocked",
  envLabel: "Daytona sandbox, 1 vCPU, 1 GiB, network blocked",
} as const;

export const PROBLEMS: ProblemDef[] = [
  {
    id: "sum-digits",
    title: "Sum of digits",
    functionName: "sum_digits",
    signature: "sum_digits(n)",
    statement:
      "Return the sum of the decimal digits of n. n may be negative; sum the digits of its absolute value.",
    sampleInput: 4096,
    sampleOutput: 19,
    practiceCases: [
      { input: 4096, expected: 19 },
      { input: -55, expected: 10 },
    ],
    gates: [
      { name: "Normal", input: 12345, expected: 15 },
      { name: "Zero", input: 0, expected: 0 },
      { name: "Single digit", input: 7, expected: 7 },
      { name: "Negative", input: -987, expected: 24 },
      { name: "Power of ten", input: 1000000, expected: 1 },
      { name: "Many nines", input: 999999, expected: 54 },
      // 9007199254740991 is the largest integer JSON/float64 carries
      // exactly; anything bigger would be rounded before it reaches
      // the sandbox and the gate would judge a different number.
      { name: "Large input", input: 9007199254740991, expected: 76 },
    ],
    baselineCode: `def sum_digits(n):
    return sum(int(d) for d in str(abs(n)))
`,
    testVersion: "v1",
  },
  {
    id: "balanced-brackets",
    title: "Balanced brackets",
    functionName: "is_balanced",
    signature: "is_balanced(s)",
    statement:
      "s contains only the bracket characters ( ) [ ] { }. Return True when every bracket is opened and closed in the correct order, otherwise False. An empty string is balanced.",
    sampleInput: "({[]})",
    sampleOutput: true,
    practiceCases: [
      { input: "({[]})", expected: true },
      { input: "(((", expected: false },
    ],
    gates: [
      { name: "Normal", input: "([]{})", expected: true },
      { name: "Empty", input: "", expected: true },
      { name: "Single opener", input: "(", expected: false },
      { name: "Crossed pairs", input: "([)]", expected: false },
      { name: "Deep nesting", input: "(([[{{}}]]))", expected: true },
      { name: "Reversed", input: ")(", expected: false },
      { name: "Long mixed", input: "{[()]}[({})]([{}])", expected: true },
    ],
    baselineCode: `def is_balanced(s):
    pairs = {")": "(", "]": "[", "}": "{"}
    stack = []
    for ch in s:
        if ch in "([{":
            stack.append(ch)
        elif ch in pairs:
            if not stack or stack.pop() != pairs[ch]:
                return False
    return not stack
`,
    testVersion: "v1",
  },
  {
    id: "merge-intervals",
    title: "Merge intervals",
    functionName: "merge_intervals",
    signature: "merge_intervals(intervals)",
    statement:
      "intervals is a list of [start, end] pairs. Merge every pair of intervals that overlap or touch — the next start is at or before the current end — and return the merged list sorted by start.",
    sampleInput: [
      [1, 3],
      [2, 4],
      [7, 9],
    ],
    sampleOutput: [
      [1, 4],
      [7, 9],
    ],
    practiceCases: [
      {
        input: [
          [1, 3],
          [2, 4],
          [7, 9],
        ],
        expected: [
          [1, 4],
          [7, 9],
        ],
      },
      {
        input: [
          [9, 10],
          [1, 2],
        ],
        expected: [
          [1, 2],
          [9, 10],
        ],
      },
    ],
    gates: [
      {
        name: "Normal",
        input: [
          [1, 3],
          [2, 6],
          [8, 10],
          [15, 18],
        ],
        expected: [
          [1, 6],
          [8, 10],
          [15, 18],
        ],
      },
      { name: "Empty", input: [], expected: [] },
      { name: "Single", input: [[5, 7]], expected: [[5, 7]] },
      {
        name: "Touching",
        input: [
          [1, 4],
          [4, 5],
        ],
        expected: [[1, 5]],
      },
      {
        name: "Unsorted",
        input: [
          [6, 8],
          [1, 3],
          [2, 4],
        ],
        expected: [
          [1, 4],
          [6, 8],
        ],
      },
      {
        name: "Nested",
        input: [
          [1, 10],
          [2, 3],
          [4, 5],
        ],
        expected: [[1, 10]],
      },
      {
        name: "Duplicates",
        input: [
          [2, 3],
          [2, 3],
          [5, 5],
          [1, 2],
        ],
        expected: [
          [1, 3],
          [5, 5],
        ],
      },
    ],
    baselineCode: `def merge_intervals(intervals):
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
`,
    testVersion: "v1",
  },
];

export function getProblem(id: string): ProblemDef | null {
  return PROBLEMS.find((p) => p.id === id) ?? null;
}

// The preset match behind the lobby's one-click entry: two sample
// codes on merge-intervals, run live in separate Daytona sandboxes.
// The left lane runs the reference implementation (a full merge); the
// right lane only sorts and never merges, so the gates part clearly —
// verified 7–2 against the gate set above. Neither code is hidden:
// both are revealed with the carved record, like any finished match.
export const PRESET_MATCH = {
  problemId: "merge-intervals",
  leftName: "Full merge",
  rightName: "Sort only",
  rightCode: `def merge_intervals(intervals):
    return sorted([list(x) for x in intervals])
`,
} as const;

/** Public view of a problem: everything except gate inputs/expectations. */
export function publicProblem(p: ProblemDef) {
  return {
    id: p.id,
    title: p.title,
    functionName: p.functionName,
    signature: p.signature,
    statement: p.statement,
    sampleInput: p.sampleInput,
    sampleOutput: p.sampleOutput,
    practiceCases: p.practiceCases,
    gateNames: p.gates.map((g) => g.name),
    gateCount: p.gates.length,
    testVersion: p.testVersion,
  };
}
