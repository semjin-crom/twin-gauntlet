import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { Gate, Torch, cap, numWord, scorePhrase } from "./arena";
import type { GateView } from "./arena";
import * as sfx from "./sfx";
import { getStoredName, storeName } from "./session";
import { formatPy, formatPyJson } from "./format";

interface RoomProps {
  code: string;
  sessionId: string;
  goLobby: () => void;
  goRoom: (code: string, replay?: boolean) => void;
  /** Opened as a recorded-match replay: label it, never call it live. */
  replay?: boolean;
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, ms) / 1000;
  const m = Math.floor(totalSec / 60);
  const s = totalSec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

function formatMs(ms: number | null): string {
  if (ms === null) return "—";
  if (ms > 0 && ms < 0.001) return "<0.001 ms";
  return `${ms.toFixed(3)} ms`;
}

/** Sandbox wall time for a whole run (claim → report), in seconds. */
function formatRunSec(ms: number | null): string {
  if (ms === null) return "—";
  return `${(ms / 1000).toFixed(2)} s`;
}

// Verdicts arrive per lane in a single subscription update (all seven
// gates at once). The arena presents them one gate at a time instead
// (DESIGN §7): REVEAL_STEP_MS per gate per lane, with the score, the
// status line and the sounds all following the presentation, and the
// verdict block held back until every gate has been presented.
const REVEAL_STEP_MS = 1400;

interface LaneLike {
  name: string;
  submitted: boolean;
  runStatus: string | null;
  passed: number | null;
  gates: {
    name: string;
    state: "pending" | "passed" | "failed";
    functionMs: number | null;
    errorName: string | null;
  }[];
}

interface DispLane {
  name: string;
  submitted: boolean;
  runStatus: string | null;
  known: number;
  displayPassed: number | null;
  gates: GateView[];
}

function knownOf(lane: LaneLike): number {
  return lane.gates.filter((g) => g.state !== "pending").length;
}

function presentLane(
  lane: LaneLike,
  revealed: number,
  roomStatus: string,
): DispLane {
  const known = knownOf(lane);
  const gates: GateView[] = lane.gates.map((g, i) => {
    if (roomStatus === "invalid") return { name: g.name, state: "pending" };
    if (i < revealed) return { name: g.name, state: g.state };
    if (
      i === revealed &&
      (known > revealed || lane.runStatus === "claimed")
    ) {
      return { name: g.name, state: "running" };
    }
    return { name: g.name, state: "pending" };
  });
  return {
    name: lane.name,
    submitted: lane.submitted,
    runStatus: lane.runStatus,
    known,
    displayPassed:
      known === 0
        ? null
        : gates.filter((g) => g.state === "passed").length,
    gates,
  };
}

function starterCode(functionName: string, signature: string): string {
  return `def ${signature}:
    # Your code. Define ${functionName} exactly as named above.
    # Pure Python, no imports beyond the standard library.
    return None
`;
}

export default function Room({
  code,
  sessionId,
  goLobby,
  goRoom,
  replay,
}: RoomProps) {
  const room = useQuery(api.rooms.getRoom, { code, sessionId });
  const joinRoom = useMutation(api.rooms.joinRoom);
  const submitCode = useMutation(api.rooms.submitCode);
  const rematch = useMutation(api.rooms.rematch);
  const retryMatch = useMutation(api.rooms.retryMatch);
  const createPresetMatch = useMutation(api.rooms.createPresetMatch);
  const requestPractice = useMutation(api.practice.requestPractice);

  const [name, setName] = useState(getStoredName());
  const [editor, setEditor] = useState("");
  const [editorProblem, setEditorProblem] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [practiceId, setPracticeId] = useState<Id<"practiceRuns"> | null>(null);
  const [showCodes, setShowCodes] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now());

  const practice = useQuery(
    api.practice.getPractice,
    practiceId ? { id: practiceId } : "skip",
  );

  // Elapsed clock while a match is live.
  const livePhase =
    room && (room.status === "preparing" || room.status === "running");
  useEffect(() => {
    if (!livePhase) return;
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [livePhase]);

  // Staged reveal of the verdicts (see REVEAL_STEP_MS above). A room
  // that is already finished or void when this page opens skips the
  // presentation: everything shows in its final state and no sounds
  // play for it.
  const [reveal, setReveal] = useState<{ left: number; right: number } | null>(
    null,
  );
  const revealFallback = (
    r: NonNullable<typeof room>,
  ): { left: number; right: number } =>
    r.status === "finished" || r.status === "invalid"
      ? { left: r.problem.gateCount, right: r.problem.gateCount }
      : { left: 0, right: 0 };

  useEffect(() => {
    if (!room || reveal !== null) return;
    setReveal(revealFallback(room));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, reveal]);

  useEffect(() => {
    if (!room || !reveal) return;
    const leftKnown = knownOf(room.left);
    const rightKnown = knownOf(room.right);
    if (reveal.left >= leftKnown && reveal.right >= rightKnown) return;
    const t = setTimeout(() => {
      setReveal((cur) =>
        cur
          ? {
              left: Math.min(cur.left + 1, leftKnown),
              right: Math.min(cur.right + 1, rightKnown),
            }
          : cur,
      );
    }, REVEAL_STEP_MS);
    return () => clearTimeout(t);
  }, [room, reveal]);

  // Sound: start on the waiting -> preparing transition, one gate sound
  // per presented gate, decision sound when the presentation completes.
  const prevStatus = useRef<string | null>(null);
  const prevReveal = useRef<{ left: number; right: number } | null>(null);
  const verdictSoundPlayed = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    if (!room) return;
    const current = reveal ?? revealFallback(room);
    if (!mounted.current) {
      mounted.current = true;
      prevStatus.current = room.status;
      prevReveal.current = current;
      if (room.status === "finished") verdictSoundPlayed.current = true;
      return;
    }
    if (prevStatus.current === "waiting" && room.status === "preparing") {
      sfx.playStart();
    }
    if (prevReveal.current) {
      const flips: ("pass" | "fail")[] = [];
      (["left", "right"] as const).forEach((side) => {
        const lane = room[side];
        const from = prevReveal.current![side];
        const to = current[side];
        for (let i = from; i < to; i++) {
          const g = lane.gates[i];
          if (g.state === "passed") flips.push("pass");
          else if (g.state === "failed") flips.push("fail");
        }
      });
      flips.forEach((kind, i) => {
        setTimeout(() => {
          if (kind === "pass") sfx.playPass();
          else sfx.playFail();
        }, i * 200);
      });
    }
    const presentationComplete =
      current.left >= knownOf(room.left) &&
      current.right >= knownOf(room.right);
    if (
      room.status === "finished" &&
      presentationComplete &&
      !verdictSoundPlayed.current
    ) {
      verdictSoundPlayed.current = true;
      if (room.winner === "draw") sfx.playDraw();
      else if (room.yourSide && room.winner === room.yourSide) sfx.playWin();
      else if (room.yourSide) sfx.playLose();
      else sfx.playWin();
    }
    prevStatus.current = room.status;
    prevReveal.current = current;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, reveal]);

  if (room === undefined) {
    return <p className="notice">Opening the room…</p>;
  }
  if (room === null) {
    return (
      <div className="notice-block">
        <p className="notice">No room with the code {code}.</p>
        <button className="btn-primary" onClick={goLobby} type="button">
          Back to the lobby
        </button>
      </div>
    );
  }

  const problem = room.problem;
  if (editorProblem !== problem.id) {
    setEditorProblem(problem.id);
    setEditor(starterCode(problem.functionName, problem.signature));
  }

  const flip = room.yourSide === "right";
  const first = flip ? room.right : room.left;
  const second = flip ? room.left : room.right;

  // Presentation lanes: gates as currently presented (see the reveal
  // machinery above). Scores and the running commentary follow these,
  // not the raw verdicts.
  const effReveal = reveal ?? revealFallback(room);
  const dispLeft = presentLane(room.left, effReveal.left, room.status);
  const dispRight = presentLane(room.right, effReveal.right, room.status);
  const dispFirst = flip ? dispRight : dispLeft;
  const dispSecond = flip ? dispLeft : dispRight;
  const revealOfFirst = flip ? effReveal.right : effReveal.left;
  const revealOfSecond = flip ? effReveal.left : effReveal.right;
  const presentationComplete =
    effReveal.left >= knownOf(room.left) &&
    effReveal.right >= knownOf(room.right);
  const verdictShown = room.status === "finished" && presentationComplete;
  const firstDataSide = flip ? "right" : "left";
  const winnerDisplay =
    room.winner === "draw"
      ? "draw"
      : room.winner === firstDataSide
        ? "first"
        : room.winner
          ? "second"
          : null;

  // The score-beam tablet is narrow: an unjoined challenger lane shows
  // its short form there (the lane head keeps the full wording).
  const tabletName = (lane: typeof first, dataSide: "left" | "right") =>
    room.mode === "duel" && !room.guestJoined && dataSide === "right"
      ? "Open lane"
      : lane.name;
  const secondDataSide = firstDataSide === "left" ? "right" : "left";

  const myLane =
    room.yourSide === "left"
      ? room.left
      : room.yourSide === "right"
        ? room.right
        : null;
  const isPlayer = room.yourSide !== null;

  const inviteUrl = `${window.location.origin}${window.location.pathname}?room=${room.code}`;

  const doJoin = async () => {
    setError(null);
    setBusy(true);
    try {
      storeName(name);
      await joinRoom({ code: room.code, sessionId, name });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not join.");
    } finally {
      setBusy(false);
    }
  };

  const doSubmit = async () => {
    setError(null);
    setBusy(true);
    try {
      await submitCode({ code: room.code, sessionId, codeText: editor });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not submit.");
    } finally {
      setBusy(false);
    }
  };

  const doPractice = async () => {
    setError(null);
    setBusy(true);
    try {
      const { id } = await requestPractice({
        sessionId,
        problemId: problem.id,
        codeText: editor,
      });
      setPracticeId(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start practice.");
    } finally {
      setBusy(false);
    }
  };

  const doRematch = async () => {
    setError(null);
    setBusy(true);
    try {
      const { code: next } = await rematch({ code: room.code, sessionId });
      goRoom(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start a rematch.");
    } finally {
      setBusy(false);
    }
  };

  const doRetry = async () => {
    setError(null);
    setBusy(true);
    try {
      await retryMatch({ code: room.code, sessionId });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not run it again.");
    } finally {
      setBusy(false);
    }
  };

  const doPresetAgain = async () => {
    setError(null);
    setBusy(true);
    try {
      const { code: next } = await createPresetMatch({});
      goRoom(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the match.");
    } finally {
      setBusy(false);
    }
  };

  // Jump the gate-by-gate presentation straight to the carved verdict.
  // prevReveal is moved along too, so no backlog of gate sounds fires;
  // the decision sound still plays once, through the usual effect.
  const skipReveal = () => {
    const full = {
      left: room.problem.gateCount,
      right: room.problem.gateCount,
    };
    prevReveal.current = full;
    setReveal(full);
  };

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  // --- score beam content -------------------------------------------------
  const scoreOf = (lane: DispLane) =>
    lane.displayPassed === null ? "–" : String(lane.displayPassed);
  let statusLine: string;
  if (room.status === "waiting") {
    statusLine =
      room.left.submitted && room.right.submitted
        ? "Both codes are sealed. The match is about to begin."
        : room.mode === "baseline"
          ? "Seal your code to face the baseline."
          : !room.guestJoined
            ? "Waiting for a challenger to take the other lane."
            : myLane?.submitted
              ? "Your code is sealed. Waiting for the other code."
              : "Both fighters are here. Seal your code.";
  } else if (room.status === "preparing") {
    statusLine = "Both codes are sealed. The sandboxes are being prepared.";
  } else if (
    room.status === "running" ||
    (room.status === "finished" && !verdictShown)
  ) {
    const a = dispFirst.displayPassed ?? 0;
    const b = dispSecond.displayPassed ?? 0;
    if (first.runStatus === "done" && second.runStatus === "done") {
      statusLine =
        "Every gate has been run. The verdict is being carved, gate by gate.";
    } else if (dispFirst.known === 0 && dispSecond.known === 0) {
      statusLine = "The gates are being run.";
    } else if (a === b) {
      statusLine = "The gates are being run. Level so far.";
    } else {
      const leader = a > b ? first : second;
      const diff = Math.abs(a - b);
      const mine = room.yourSide
        ? (flip ? room.right : room.left) === leader
        : false;
      statusLine = room.yourSide
        ? mine
          ? `Your code leads by ${numWord(diff)} ${diff === 1 ? "gate" : "gates"}.`
          : `${leader.name} leads by ${numWord(diff)} ${diff === 1 ? "gate" : "gates"}.`
        : `${leader.name} leads by ${numWord(diff)} ${diff === 1 ? "gate" : "gates"}.`;
    }
  } else if (room.status === "invalid") {
    statusLine = "No verdict was carved.";
  } else {
    statusLine = "";
  }

  let verdictLine: string | null = null;
  if (verdictShown && room.winner) {
    const fp = first.passed ?? 0;
    const sp = second.passed ?? 0;
    if (room.winner === "draw") {
      verdictLine = `A draw. ${cap(numWord(fp))} ${fp === 1 ? "gate" : "gates"} each.`;
    } else if (winnerDisplay === "first") {
      verdictLine =
        room.yourSide && room.winner === room.yourSide
          ? `You win. ${scorePhrase(fp, sp)}.`
          : `${first.name} wins. ${scorePhrase(fp, sp)}.`;
    } else {
      verdictLine =
        room.yourSide && room.winner === room.yourSide
          ? `You win. ${scorePhrase(sp, fp)}.`
          : `${second.name} wins. ${scorePhrase(sp, fp)}.`;
    }
  }

  const torchState = (which: "first" | "second"): "lit" | "big" | "out" => {
    if (!verdictShown || !room.winner) return "lit";
    if (room.winner === "draw") return "lit";
    return winnerDisplay === which ? "big" : "out";
  };

  const laneStep = (lane: DispLane, revealedCount: number): string => {
    if (room.status === "waiting") {
      return lane.submitted ? "Code sealed" : "No code yet";
    }
    if (lane.runStatus === "infra_error") return "Run failed";
    if (revealedCount < lane.known) {
      return `Gate ${revealedCount + 1} of ${problem.gateCount}`;
    }
    if (lane.runStatus === "done") {
      return `${lane.displayPassed ?? 0} of ${problem.gateCount} gates`;
    }
    if (lane.runStatus === "claimed") return "Running the gates";
    if (room.status === "preparing" || room.status === "running") {
      return "Sealed, waiting to run";
    }
    return `${lane.displayPassed ?? 0} of ${problem.gateCount} gates`;
  };

  const renderLane = (
    lane: DispLane,
    side: "a" | "b",
    revealedCount: number,
  ) => (
    <section
      className="lane"
      aria-label={`${lane.name}'s progress`}
      key={side}
    >
      <div className="lane-head">
        <span className={`name ${side}`}>{lane.name}</span>
        <span className="fn-m">{problem.functionName}.py</span>
        <span className="step">{laneStep(lane, revealedCount)}</span>
      </div>
      <div className="gates">
        {lane.gates.map((g, i) => (
          <Gate key={i} gate={g} side={side} />
        ))}
      </div>
    </section>
  );

  return (
    <div>
      <div className="problem">
        <span className="p-name">{problem.signature}</span>
        <span className="p-desc">{problem.statement}</span>
      </div>

      {replay && room.status === "finished" && (
        <p className="replay-banner">
          Recorded match — this is a replay of the carved record, not a
          live run.
        </p>
      )}

      <section className="arena" aria-label="Arena">
        <div className="entablature">
          <Torch state={torchState("first")} />
          <div className="score-block">
            <div className="fighters">
              <div className="tablet">
                <div className="who a">{tabletName(first, firstDataSide)}</div>
                <div className="fn">{problem.functionName}.py</div>
              </div>
              <div className="score-num">
                {dispFirst.displayPassed === null &&
                dispSecond.displayPassed === null ? (
                  <span className="dash">—</span>
                ) : (
                  <>
                    <span className="n-a">{scoreOf(dispFirst)}</span>
                    <span className="dash">—</span>
                    <span className="n-b">{scoreOf(dispSecond)}</span>
                  </>
                )}
              </div>
              <div className="tablet right">
                <div className="who b">{tabletName(second, secondDataSide)}</div>
                <div className="fn">{problem.functionName}.py</div>
              </div>
            </div>
            {verdictLine ? (
              <div className="status-line verdict reveal-item">{verdictLine}</div>
            ) : (
              <div className="status-line">{statusLine}</div>
            )}
            {livePhase && room.startedAt && (
              <div className="elapsed">
                Elapsed {formatElapsed(now - room.startedAt)}
              </div>
            )}
            {room.status === "finished" && !verdictShown && (
              <div className="skip-row">
                <span className="skip-note">
                  The verdict is in — the gates are opening one by one.
                </span>
                <button
                  className="btn-quiet"
                  onClick={skipReveal}
                  type="button"
                >
                  Skip the presentation
                </button>
              </div>
            )}
          </div>
          <Torch state={torchState("second")} />
        </div>

        <div className="gates-pair" aria-label="Gate by gate, both lanes">
          <div className="gp-row gp-head">
            <span className="gp-name">Gate</span>
            <span className="gp-mark a">{first.name}</span>
            <span className="gp-mark b">{second.name}</span>
          </div>
          {problem.gateNames.map((gateName, i) => {
            const mark = (g: GateView) =>
              g.state === "passed"
                ? "✓"
                : g.state === "failed"
                  ? "×"
                  : g.state === "running"
                    ? "…"
                    : "–";
            return (
              <div className="gp-row" key={i}>
                <span className="gp-name">{gateName}</span>
                <span className={`gp-mark a ${dispFirst.gates[i].state}`}>
                  {mark(dispFirst.gates[i])}
                </span>
                <span className={`gp-mark b ${dispSecond.gates[i].state}`}>
                  {mark(dispSecond.gates[i])}
                </span>
              </div>
            );
          })}
        </div>

        <div className="lanes">
          {renderLane(dispFirst, "a", revealOfFirst)}
          {renderLane(dispSecond, "b", revealOfSecond)}
        </div>
      </section>

      {(room.status === "preparing" || room.status === "running") &&
        !room.executorUp && (
          <p className="notice">
            The arena executor is not answering. This match cannot run
            until it returns — if it stays away, the match is voided
            honestly rather than decided.
          </p>
        )}

      {error && <p className="error-banner">{error}</p>}

      {room.status === "waiting" && (
        <div className="panel-stack">
          {room.mode === "duel" && (
            <div className="invite-strip">
              <span className="is-label">
                {room.guestJoined
                  ? `${room.guestName} has the other lane. Spectator link:`
                  : "Challenger's invite link:"}
              </span>
              <code className="invite-url">{inviteUrl}</code>
              <button
                className="btn-secondary"
                onClick={copyInvite}
                type="button"
              >
                {copied ? "Copied" : "Copy link"}
              </button>
            </div>
          )}

          {!isPlayer && room.mode === "duel" && !room.guestJoined && (
            <section className="panel">
              <h2>Take the other lane</h2>
              <label className="field">
                <span>Your name</span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Challenger"
                  maxLength={24}
                />
              </label>
              <button
                className="btn-primary"
                onClick={doJoin}
                disabled={busy}
                type="button"
              >
                Join this room
              </button>
            </section>
          )}
          {!isPlayer && (room.guestJoined || room.mode === "baseline") && (
            <p className="notice">You are watching this room.</p>
          )}

          {isPlayer && myLane && !myLane.submitted && (
            <section className="panel">
              <h2>Your code</h2>
              <p className="fine">
                Python only. Define {problem.functionName} exactly as named.
                Once sealed, your code cannot be changed. When the match
                finishes, both codes become part of the public record —
                anyone with this room&rsquo;s link can read them. If the
                arena voids the match, the codes stay hidden. Sample:{" "}
                {problem.signature}({formatPy(problem.sampleInput)})
                returns {formatPy(problem.sampleOutput)}. The seven
                gates are: {problem.gateNames.join(", ")}. Their inputs are
                not shown during the match; they join the record when it
                is carved.
              </p>
              <textarea
                className="editor"
                value={editor}
                onChange={(e) => setEditor(e.target.value)}
                spellCheck={false}
                rows={12}
              />
              <div className="actions">
                <button
                  className="btn-primary"
                  onClick={doSubmit}
                  disabled={busy}
                  type="button"
                >
                  {room.mode === "baseline"
                    ? "Seal my code and run"
                    : "Seal my code"}
                </button>
                <button
                  className="btn-quiet"
                  onClick={doPractice}
                  disabled={busy}
                  type="button"
                >
                  Try the practice cases first
                </button>
              </div>
              {practiceId && (
                <div className="practice">
                  {practice === undefined && <p>Running your code…</p>}
                  {practice && practice.status !== "done" && (
                    <p>
                      {practice.status === "infra_error"
                        ? "The practice run could not be completed."
                        : "Running your code…"}
                    </p>
                  )}
                  {practice && practice.status === "done" && practice.results && (
                    <ul className="practice-list">
                      {(
                        practice.results as {
                          input: unknown;
                          expected: unknown;
                          valueJson: string | null;
                          errorName: string | null;
                          passed: boolean;
                        }[]
                      ).map((r, i) => (
                        <li key={i} className={r.passed ? "ok" : "bad"}>
                          <span className="p-mark">{r.passed ? "✓" : "×"}</span>
                          <code>
                            {problem.functionName}(
                            {formatPy(r.input)}) →{" "}
                            {r.errorName
                              ? `raised ${r.errorName}`
                              : formatPyJson(r.valueJson)}
                          </code>
                          {!r.passed && (
                            <span className="p-expected">
                              expected {formatPy(r.expected)}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </section>
          )}
          {isPlayer && myLane?.submitted && (
            <p className="notice">
              Your code is sealed.
              {room.mode === "duel" &&
                " The match starts when the other code is sealed too."}
            </p>
          )}

          {room.mode === "baseline" && (
            <section className="panel">
              <h2>The baseline</h2>
              <p>
                The other lane runs the judges&rsquo; reference code on the
                same seven gates, in its own sandbox, every time.
              </p>
            </section>
          )}
        </div>
      )}

      {room.status === "invalid" && (
        <div className="panel-stack">
          <section className="panel reveal-item">
            <h2>Match void</h2>
            <p>
              {room.invalidReason ??
                "This match does not count. No verdict was carved."}
            </p>
            <div className="actions">
              {room.invalidKind === "infra" && isPlayer && (
                <button
                  className="btn-primary"
                  onClick={doRetry}
                  disabled={busy}
                  type="button"
                >
                  Run it again
                </button>
              )}
              {isPlayer && !room.rematchCode && (
                <button
                  className="btn-secondary"
                  onClick={doRematch}
                  disabled={busy}
                  type="button"
                >
                  Start a fresh room
                </button>
              )}
              {room.rematchCode && (
                <button
                  className="btn-primary"
                  onClick={() => goRoom(room.rematchCode!)}
                  type="button"
                >
                  Go to the fresh room
                </button>
              )}
              <button className="btn-secondary" onClick={goLobby} type="button">
                Lobby
              </button>
            </div>
          </section>
        </div>
      )}

      {verdictShown && (
        <>
          <div className="actions reveal-item" style={{ animationDelay: "100ms" }}>
            {room.mode === "preset" && !isPlayer && (
              <button
                className="btn-primary"
                onClick={doPresetAgain}
                disabled={busy}
                type="button"
              >
                Run the preset match again
              </button>
            )}
            {isPlayer && !room.rematchCode && (
              <button
                className="btn-primary"
                onClick={doRematch}
                disabled={busy}
                type="button"
              >
                Rematch
              </button>
            )}
            {room.rematchCode && (
              <button
                className="btn-primary"
                onClick={() => goRoom(room.rematchCode!)}
                type="button"
              >
                Go to the rematch room
              </button>
            )}
            <button
              className="btn-secondary"
              onClick={copyInvite}
              type="button"
            >
              {copied ? "Copied" : "Copy the record link"}
            </button>
            <button
              className="btn-secondary"
              onClick={() => setShowCodes((s) => !s)}
              type="button"
            >
              {showCodes ? "Hide both codes" : "View both codes"}
            </button>
            <button className="btn-secondary" onClick={goLobby} type="button">
              New room
            </button>
          </div>

          {room.keyGate &&
            (() => {
              const kg = room.keyGate;
              const kgFirst = flip ? kg.right : kg.left;
              const kgSecond = flip ? kg.left : kg.right;
              const outcome = (o: typeof kgFirst) =>
                o.errorName
                  ? `raised ${o.errorName}`
                  : `returned ${formatPyJson(o.valueJson)}`;
              return (
                <section
                  className="panel keygate reveal-item"
                  style={{ animationDelay: "150ms" }}
                  aria-label="Where the match turned"
                >
                  <h2>Where the match turned</h2>
                  <p className="fine">
                    Gate {kg.gateIndex + 1} of {problem.gateCount} —{" "}
                    {kg.gateName} — is the first gate the two codes parted
                    on. This is what each side actually did with it:
                  </p>
                  <div className="kg-grid">
                    <div>
                      <span className="k">Input</span>
                      <code>{formatPy(kg.input)}</code>
                    </div>
                    <div>
                      <span className="k">Expected</span>
                      <code>{formatPy(kg.expected)}</code>
                    </div>
                    <div>
                      <span className="k">{first.name}</span>
                      <code>
                        {kgFirst.passed ? "✓ " : "× "}
                        {outcome(kgFirst)}
                      </code>
                    </div>
                    <div>
                      <span className="k">{second.name}</span>
                      <code>
                        {kgSecond.passed ? "✓ " : "× "}
                        {outcome(kgSecond)}
                      </code>
                    </div>
                  </div>
                  <p className="fine">
                    <button
                      className="btn-quiet"
                      onClick={() => setShowCodes(true)}
                      type="button"
                    >
                      View both codes
                    </button>{" "}
                    to see why — then{" "}
                    {room.mode === "preset"
                      ? "run the preset match again."
                      : "take the rematch."}
                  </p>
                </section>
              );
            })()}

          {showCodes && (
            <div className="codes reveal-item">
              {[first, second].map((lane, i) => (
                <section className="panel" key={i}>
                  <h2>
                    {lane.name} — {problem.functionName}.py
                  </h2>
                  <pre className="code-view">{lane.code ?? ""}</pre>
                </section>
              ))}
            </div>
          )}

          <section
            className="record reveal-item"
            style={{ animationDelay: "200ms" }}
            aria-label="Judges' record"
          >
            <h2>Judges&rsquo; record</h2>
            <div className="record-meta">
              <div>
                <span className="k">Problem</span>
                <span className="v">
                  {problem.functionName}, test set {problem.testVersion}
                </span>
              </div>
              <div>
                <span className="k">Environment</span>
                <span className="v">
                  Daytona sandbox, 1 vCPU, 1 GiB, network blocked
                </span>
              </div>
              <div>
                <span className="k">Limit</span>
                <span className="v">20 seconds per gate</span>
              </div>
              <div>
                <span className="k">Run at</span>
                <span className="v">
                  {room.finishedAt
                    ? new Date(room.finishedAt).toLocaleString()
                    : "—"}
                </span>
              </div>
              <div>
                <span className="k">Sandboxes</span>
                <span className="v break">
                  {first.sandboxId ?? "—"} · {second.sandboxId ?? "—"}
                </span>
              </div>
              <div>
                <span className="k">Execution</span>
                <span className="v">
                  {first.name} {formatRunSec(first.runMs)} · {second.name}{" "}
                  {formatRunSec(second.runMs)}
                </span>
              </div>
            </div>
            <div className="verdicts-wrap">
              <table className="verdicts">
                <thead>
                  <tr>
                    <th>Gate</th>
                    <th>{first.name}</th>
                    <th className="num">Time</th>
                    <th>{second.name}</th>
                    <th className="num">Time</th>
                  </tr>
                </thead>
                <tbody>
                  {problem.gateNames.map((gateName, i) => {
                    const a = first.gates[i];
                    const b = second.gates[i];
                    const cell = (g: typeof a) =>
                      g.state === "passed" ? (
                        <span className="mark-pass">Passed</span>
                      ) : (
                        <span className="mark-fail">
                          Failed
                          {g.errorName
                            ? ` (${g.errorName})`
                            : " (wrong value)"}
                        </span>
                      );
                    return (
                      <tr key={i}>
                        <td>{gateName}</td>
                        <td>{a ? cell(a) : "—"}</td>
                        <td className="num">{formatMs(a?.functionMs ?? null)}</td>
                        <td>{b ? cell(b) : "—"}</td>
                        <td className="num">{formatMs(b?.functionMs ?? null)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="record-note">
              Both lanes ran under identical conditions — each lane
              started in one fresh Daytona sandbox, same size, network
              blocked. The ids above are the sandboxes each lane finished
              in: if a lane&rsquo;s sandbox vanished mid-run and its gate
              was retried, the lane finished in a replacement sandbox.
              Execution time is shown for reference: the
              per-gate times are the functions&rsquo; own, and
              &ldquo;Execution&rdquo; is each lane&rsquo;s run as the arena
              clocked it — from the moment the executor claimed the lane
              to the moment it reported back. Sandbox creation happens
              inside that window (the executor builds the sandbox after
              claiming the lane, and a replacement the same way); the
              finishing sandbox&rsquo;s deletion is attempted after the
              report, so it is not counted, while a replaced
              sandbox&rsquo;s
              deletion is attempted at replacement time. The gate-by-gate
              presentation on this page is slower than the run by design.
              The match is decided by gates passed only; equal gates are
              a draw.
            </p>
          </section>
        </>
      )}
    </div>
  );
}
