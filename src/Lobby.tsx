import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "../convex/_generated/api";
import { getStoredName, storeName } from "./session";
import { formatPy } from "./format";

interface LobbyProps {
  sessionId: string;
  goRoom: (code: string, replay?: boolean) => void;
}

export default function Lobby({ sessionId, goRoom }: LobbyProps) {
  const problems = useQuery(api.rooms.listProblems, {});
  const records = useQuery(api.rooms.listRecentRecords, {});
  const arena = useQuery(api.rooms.arenaStatus, {});
  const createRoom = useMutation(api.rooms.createRoom);
  const createPresetMatch = useMutation(api.rooms.createPresetMatch);
  const joinRoom = useMutation(api.rooms.joinRoom);

  const [name, setName] = useState(getStoredName());
  const [problemId, setProblemId] = useState<string>("merge-intervals");
  const [mode, setMode] = useState<"duel" | "baseline">("duel");
  const [joinCode, setJoinCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Which action is waiting on its mutation (and the room transition that
  // follows it). Each button shows its own waiting label while it runs, so
  // a press never looks unanswered.
  const [busyAction, setBusyAction] = useState<
    "preset" | "create" | "join" | null
  >(null);
  const busy = busyAction !== null;

  // The flagship trial (merge intervals) leads the list; it is also
  // the preset match's trial, so the lobby has one face.
  const orderedProblems = problems
    ? [...problems].sort((a, b) =>
        a.id === "merge-intervals" ? -1 : b.id === "merge-intervals" ? 1 : 0,
      )
    : problems;

  const doPreset = async () => {
    setError(null);
    setBusyAction("preset");
    try {
      const { code } = await createPresetMatch({});
      goRoom(code);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the match.");
    } finally {
      setBusyAction(null);
    }
  };

  const doWatchRecord = () => {
    if (arena?.latestRecordCode) goRoom(arena.latestRecordCode, true);
  };

  const doCreate = async () => {
    setError(null);
    setBusyAction("create");
    try {
      storeName(name);
      const { code } = await createRoom({
        sessionId,
        name,
        problemId,
        mode,
      });
      goRoom(code);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the room.");
    } finally {
      setBusyAction(null);
    }
  };

  const doJoin = async () => {
    setError(null);
    setBusyAction("join");
    try {
      storeName(name);
      const clean = joinCode.trim().toUpperCase();
      await joinRoom({ code: clean, sessionId, name });
      goRoom(clean);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not join that room.");
    } finally {
      setBusyAction(null);
    }
  };

  // Until the first heartbeat check answers, assume live matches are
  // available; the status query settles within a moment.
  const executorUp = arena === undefined ? true : arena.executorUp;
  const hasRecord = !!arena?.latestRecordCode;

  return (
    <div>
      <p className="lede">
        Two Python functions enter the same trial. Both run the same seven
        gates in separate Daytona sandboxes — the code that opens
        more gates wins, and the judges&rsquo; record shows exactly how.
        Gate inputs stay out of sight until the record is carved, and the
        expected answers stay behind the judges&rsquo; wall while the
        match runs — once the verdict is carved, the record reveals the
        expected answer for the one gate where the match turned.
        Speed never decides; equal gates are a draw.
      </p>

      {error && <p className="error-banner">{error}</p>}

      <section className="panel preset-panel">
        <h2>Preset match</h2>
        <p>
          Two sample codes take on <strong>Merge intervals</strong>, live:
          one merges overlapping intervals properly, the other only sorts
          and never merges. No typing, no invite, no signup — the arena
          seals both codes and runs them in separate Daytona sandboxes
          while you watch the gates.
        </p>
        {executorUp ? (
          <button
            className="btn-primary"
            onClick={doPreset}
            disabled={busy}
            aria-busy={busyAction === "preset"}
            type="button"
          >
            {busyAction === "preset"
              ? "Opening the arena…"
              : "Run the preset match now"}
          </button>
        ) : hasRecord ? (
          <>
            <p className="fine">
              The arena executor is away right now, so a live match cannot
              run. You can still watch a recorded match — a replay of a
              real carved verdict, not a live run.
            </p>
            <button
              className="btn-primary"
              onClick={doWatchRecord}
              disabled={busy}
              type="button"
            >
              Watch a recorded match
            </button>
          </>
        ) : (
          <p className="fine">
            The arena executor is away right now, and no match has been
            carved yet to replay. Live matches return when it does.
          </p>
        )}
      </section>

      <section className="panel">
        <h2>Start a match</h2>
        <div className="field">
          <span>The trial</span>
          <div className="problem-cards">
            {orderedProblems === undefined && (
              <p className="fine">Loading trials…</p>
            )}
            {orderedProblems?.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`problem-card${problemId === p.id ? " selected" : ""}`}
                onClick={() => setProblemId(p.id)}
              >
                <span className="pc-title">{p.title}</span>
                <span className="pc-sig">{p.signature}</span>
                <span className="pc-sample">
                  {formatPy(p.sampleInput)} → {formatPy(p.sampleOutput)}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <span>The other lane</span>
          <div className="segmented">
            <button
              type="button"
              className={mode === "duel" ? "selected" : ""}
              onClick={() => setMode("duel")}
            >
              A challenger, by invite link
            </button>
            <button
              type="button"
              className={mode === "baseline" ? "selected" : ""}
              onClick={() => setMode("baseline")}
            >
              The baseline code, solo
            </button>
          </div>
        </div>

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
          onClick={doCreate}
          disabled={busy}
          aria-busy={busyAction === "create"}
          type="button"
        >
          {busyAction === "create" ? "Carving the room…" : "Create room"}
        </button>
      </section>

      <section className="panel">
        <h2>Join a room</h2>
        <div className="join-row">
          <label className="field grow">
            <span>Room code</span>
            <input
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
              placeholder="K7Q2"
              maxLength={4}
              className="code-input"
            />
          </label>
          <button
            className="btn-primary"
            onClick={doJoin}
            disabled={busy || joinCode.trim().length < 4}
            aria-busy={busyAction === "join"}
            type="button"
          >
            {busyAction === "join" ? "Opening the gate…" : "Join"}
          </button>
        </div>
      </section>

      {records && records.length > 0 && (
        <section className="panel">
          <h2>Carved records</h2>
          <ul className="records">
            {records.map((r) => (
              <li key={r.code}>
                <button
                  type="button"
                  className="record-row"
                  onClick={() => goRoom(r.code)}
                >
                  <span className="r-problem">
                    {r.functionName} — {r.problemTitle}
                  </span>
                  <span className="r-score">
                    {r.leftName} {r.leftPassed} — {r.rightPassed} {r.rightName}
                  </span>
                  <span className="r-date">
                    {new Date(r.finishedAt).toLocaleDateString()}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
