// Pure match logic, shared by the Convex functions and the unit tests.

/** Stable JSON stringify: object keys sorted recursively. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") +
    "}"
  );
}

/** Deep equality for JSON-shaped values (numbers, strings, bools, arrays, objects). */
export function valuesEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

export type Winner = "left" | "right" | "draw";

/** The whole verdict rule: passed gates only. Speed never decides. */
export function computeWinner(leftPassed: number, rightPassed: number): Winner {
  if (leftPassed > rightPassed) return "left";
  if (rightPassed > leftPassed) return "right";
  return "draw";
}

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** 4-character room code from an unambiguous alphabet (no I, L, O, 0, 1). */
export function makeRoomCode(rand: () => number = Math.random): string {
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += CODE_ALPHABET[Math.floor(rand() * CODE_ALPHABET.length)];
  }
  return code;
}

export function sanitizeName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, " ").slice(0, 24);
  return name.length > 0 ? name : "Challenger";
}
