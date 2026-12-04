// Team-name comparison for World ↔ Polymarket matching (spec 016 T003). Pure: no I/O.

/** Lowercase ASCII tokens: accents stripped, "&" → "and", punctuation dropped. */
export function nameTokens(s: string): string[] {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’.]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

export const normName = (s: string): string => nameTokens(s).join(" ");

/**
 * World prefixes US pro teams with a short city code ("CHI Bulls", "LA Rams"); the nickname alone is
 * what Polymarket lists ("Bulls"). Returns the title without that code, or null when there is none.
 */
export function stripCityCode(worldTitle: string): string | null {
  const m = /^[A-Z]{2,3} (.+)$/.exec(worldTitle.trim());
  return m?.[1] ?? null;
}

const startsWith = (a: string[], b: string[]) => b.length <= a.length && b.every((t, i) => a[i] === t);
const endsWith = (a: string[], b: string[]) =>
  b.length <= a.length && b.every((t, i) => a[a.length - b.length + i] === t);

function pairScore(w: string[], p: string[]): number {
  if (w.length === 0 || p.length === 0) return 0;
  if (w.join(" ") === p.join(" ")) return 1;
  // "Princeton" vs "Princeton Tigers": one extra word (a nickname) on Polymarket's side.
  if (startsWith(p, w) && p.length - w.length === 1) return 0.9;
  // "Duke" vs "Duke Blue Devils": a two-word nickname; scored lower ("Texas" vs "Texas State Bobcats" too).
  if (startsWith(p, w) && p.length - w.length === 2) return 0.85;
  // "Elversberg" vs "SV 07 Elversberg", "VfB Stuttgart" vs "Stuttgart": a short club prefix on one side.
  if (endsWith(p, w) && p.length - w.length <= 2) return 0.9;
  if (endsWith(w, p) && w.length - p.length <= 2) return 0.9;
  const ws = new Set(w);
  const ps = new Set(p);
  const inter = [...ws].filter((t) => ps.has(t)).length;
  return (0.8 * inter) / new Set([...ws, ...ps]).size;
}

/**
 * How well a World team title names a Polymarket label, in [0, 1]: 1 exact, 0.9 nickname or club prefix,
 * 0.85 two-word nickname, otherwise 0.8 × token overlap. Compared with and without World's city code.
 */
export function fuzzyTeamScore(worldTitle: string, pmLabel: string): number {
  const p = nameTokens(pmLabel);
  const variants = [worldTitle, stripCityCode(worldTitle)].filter((v): v is string => v !== null);
  return Math.max(...variants.map((v) => pairScore(nameTokens(v), p)));
}
