import { useCallback, useEffect, useState } from "react";
import Lobby from "./Lobby";
import Room from "./Room";
import { getSessionId } from "./session";
import { setSfxEnabled, sfxEnabled } from "./sfx";

// The live app requires a Convex URL; without one (a bare static
// preview) main.tsx renders OfflineApp instead and this component is
// never mounted.
export default function App() {
  const [sessionId] = useState(getSessionId);
  const [roomCode, setRoomCode] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).get("room"),
  );
  // Set when a room is opened as a recorded-match replay (the lobby's
  // fallback while the executor is away), so the room can label itself
  // as a recording rather than a live run.
  const [replay, setReplay] = useState<boolean>(
    () => new URLSearchParams(window.location.search).get("replay") === "1",
  );
  const [sound, setSound] = useState(sfxEnabled());

  const goRoom = useCallback((code: string, asReplay = false) => {
    const url = new URL(window.location.href);
    url.searchParams.set("room", code);
    if (asReplay) url.searchParams.set("replay", "1");
    else url.searchParams.delete("replay");
    window.history.pushState({}, "", url);
    setRoomCode(code);
    setReplay(asReplay);
  }, []);

  const goLobby = useCallback(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete("room");
    url.searchParams.delete("replay");
    window.history.pushState({}, "", url);
    setRoomCode(null);
    setReplay(false);
  }, []);

  useEffect(() => {
    const onPop = () => {
      const params = new URLSearchParams(window.location.search);
      setRoomCode(params.get("room"));
      setReplay(params.get("replay") === "1");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const toggleSound = () => {
    const next = !sound;
    setSound(next);
    setSfxEnabled(next);
  };

  return (
    <div className="page">
      <header className="topbar">
        <button className="wordmark" onClick={goLobby} type="button">
          Twin Gauntlet
        </button>
        <div className="spacer"></div>
        {roomCode && <div className="room-code">Room {roomCode}</div>}
        <button
          className="sfx-toggle"
          onClick={toggleSound}
          type="button"
          aria-pressed={sound}
        >
          Sound: {sound ? "on" : "off"}
        </button>
      </header>

      {roomCode ? (
        <Room
          key={roomCode}
          code={roomCode}
          sessionId={sessionId}
          goLobby={goLobby}
          goRoom={goRoom}
          replay={replay}
        />
      ) : (
        <Lobby sessionId={sessionId} goRoom={goRoom} />
      )}
    </div>
  );
}
