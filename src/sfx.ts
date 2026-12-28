// Sound effects, synthesized with WebAudio only (DESIGN §8).
// No audio files. Sounds map to real events only: the match starting,
// a gate's verdict landing, and the final decision. The toggle lives
// in the header; the choice persists in localStorage under `tg-sfx`.

const STORAGE_KEY = "tg-sfx";

export function sfxEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setSfxEnabled(on: boolean) {
  try {
    localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  } catch {
    // storage unavailable; the toggle still works for this session
  }
}

let ctx: AudioContext | null = null;
const lastPlayed = new Map<string, number>();

function audio(): AudioContext | null {
  if (!sfxEnabled()) return null;
  if (!ctx) {
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
  }
  if (ctx.state === "suspended") void ctx.resume();
  return ctx;
}

function dedupe(key: string): boolean {
  const now = performance.now();
  const last = lastPlayed.get(key) ?? -Infinity;
  if (now - last < 60) return true;
  lastPlayed.set(key, now);
  return false;
}

interface ToneOpts {
  type: OscillatorType;
  from: number;
  to?: number;
  dur: number;
  gain: number;
  delay?: number;
  amHz?: number;
}

function tone({ type, from, to, dur, gain, delay = 0, amHz }: ToneOpts) {
  const ac = audio();
  if (!ac) return;
  const t0 = ac.currentTime + delay;
  const osc = ac.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(from, t0);
  if (to !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(to, 1), t0 + dur);
  }
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(gain, t0 + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  if (amHz) {
    const lfo = ac.createOscillator();
    lfo.frequency.value = amHz;
    const lfoGain = ac.createGain();
    lfoGain.gain.value = gain * 0.5;
    lfo.connect(lfoGain);
    lfoGain.connect(g.gain);
    lfo.start(t0);
    lfo.stop(t0 + dur);
  }
  osc.connect(g).connect(ac.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}

function noise(opts: {
  dur: number;
  gain: number;
  delay?: number;
  filterType: BiquadFilterType;
  from: number;
  to?: number;
  q?: number;
}) {
  const ac = audio();
  if (!ac) return;
  const t0 = ac.currentTime + (opts.delay ?? 0);
  const len = Math.max(1, Math.floor(ac.sampleRate * opts.dur));
  const buffer = ac.createBuffer(1, len, ac.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  const src = ac.createBufferSource();
  src.buffer = buffer;
  const filter = ac.createBiquadFilter();
  filter.type = opts.filterType;
  filter.Q.value = opts.q ?? 0.8;
  filter.frequency.setValueAtTime(opts.from, t0);
  if (opts.to !== undefined) {
    filter.frequency.exponentialRampToValueAtTime(opts.to, t0 + opts.dur);
  }
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(opts.gain, t0 + opts.dur * 0.28);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + opts.dur);
  src.connect(filter).connect(g).connect(ac.destination);
  src.start(t0);
  src.stop(t0 + opts.dur + 0.05);
}

/** Match start: a heavy latch and stone scraping. */
export function playStart() {
  if (dedupe("start")) return;
  tone({ type: "sine", from: 150, to: 55, dur: 0.28, gain: 0.18 });
  noise({ dur: 0.22, gain: 0.05, filterType: "lowpass", from: 400 });
}

/** A gate opens: wood creaking and a small knock. */
export function playPass() {
  if (dedupe("pass")) return;
  tone({
    type: "sawtooth",
    from: 82,
    to: 58,
    dur: 0.32,
    gain: 0.06,
    amHz: 9,
  });
  tone({ type: "sine", from: 170, dur: 0.07, gain: 0.08, delay: 0.24 });
}

/** A gate is barred: iron ringing. */
export function playFail() {
  if (dedupe("fail")) return;
  tone({ type: "square", from: 196, dur: 0.16, gain: 0.1 });
  tone({ type: "square", from: 294, dur: 0.16, gain: 0.07 });
  noise({ dur: 0.02, gain: 0.06, filterType: "highpass", from: 2000 });
}

/** Victory: a crowd swell and a horn fifth. */
export function playWin() {
  if (dedupe("win")) return;
  noise({
    dur: 1.8,
    gain: 0.2,
    filterType: "bandpass",
    from: 500,
    to: 950,
    q: 0.6,
  });
  tone({ type: "triangle", from: 392, dur: 0.6, gain: 0.08, delay: 0.15 });
  tone({ type: "triangle", from: 523, dur: 0.6, gain: 0.08, delay: 0.15 });
}

/** Defeat: a lone descending horn, distant murmur. */
export function playLose() {
  if (dedupe("lose")) return;
  tone({ type: "triangle", from: 196, to: 147, dur: 0.7, gain: 0.08 });
  noise({ dur: 0.9, gain: 0.04, filterType: "bandpass", from: 600, q: 0.6 });
}

/** Draw: a murmur and a single horn note. */
export function playDraw() {
  if (dedupe("draw")) return;
  noise({ dur: 0.8, gain: 0.05, filterType: "bandpass", from: 600, q: 0.6 });
  tone({ type: "triangle", from: 330, dur: 0.4, gain: 0.07, delay: 0.1 });
}
