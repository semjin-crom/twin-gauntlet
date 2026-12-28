// Arena pieces shared by the live match view: torches and gates.
// Visual language is DESIGN.md v2 (arena); the mock in design-mock-v2/
// is the reference rendering.

export type GateState = "passed" | "failed" | "running" | "pending";

export interface GateView {
  name: string;
  state: GateState;
}

export function Torch({ state }: { state: "lit" | "big" | "out" }) {
  if (state === "out") {
    return (
      <div className="torch out" aria-hidden="true">
        <div className="flame-wrap">
          <div>
            <div className="smoke"></div>
            <div className="ember"></div>
          </div>
        </div>
        <div className="cup"></div>
        <div className="stem"></div>
      </div>
    );
  }
  return (
    <div className={`torch lit${state === "big" ? " big" : ""}`} aria-hidden="true">
      <div className="halo"></div>
      <div className="flame-wrap">
        <svg className="flame" viewBox="0 0 40 64">
          <path
            d="M20 1 C27 13 35 23 35 38 A15 15 0 1 1 5 38 C5 23 13 13 20 1 Z"
            fill="#E8862E"
          />
          <path
            d="M20 26 C24 33 27 37 27 44 A7 7 0 1 1 13 44 C13 37 16 33 20 26 Z"
            fill="#FFD98A"
          />
        </svg>
      </div>
      <div className="cup"></div>
      <div className="stem"></div>
    </div>
  );
}

export function Gate({
  gate,
  side,
}: {
  gate: GateView;
  side: "a" | "b";
}) {
  const cls =
    gate.state === "passed"
      ? `gate passed ${side}`
      : gate.state === "failed"
        ? "gate failed"
        : gate.state === "running"
          ? `gate running ${side}`
          : "gate pending";
  return (
    <div className={cls}>
      <div className="doorway">
        <div className="door">
          <div className="chamber">
            {gate.state === "passed" && <span className="mark">✓</span>}
          </div>
          <div className="leaf"></div>
          {gate.state === "failed" && (
            <>
              <div className="fmark">×</div>
              <div className="bar"></div>
            </>
          )}
        </div>
      </div>
      <div className="g-name">{gate.name}</div>
    </div>
  );
}

const NUM_WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
];

export function numWord(n: number): string {
  return NUM_WORDS[n] ?? String(n);
}

export function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "Six gates to four" / "Five gates each" score phrasing for verdicts. */
export function scorePhrase(first: number, second: number): string {
  return `${cap(numWord(first))} ${first === 1 ? "gate" : "gates"} to ${numWord(second)}`;
}
