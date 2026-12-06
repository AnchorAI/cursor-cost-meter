import { ChatEstimate, TurnEstimate } from './estimate';
import { lookupPrice, Price } from './pricing';

export interface UsageRow {
  ts: number;
  model: string;
  costUsd?: number;
  totalTokens?: number;
  cacheWriteTokens?: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
}

export interface ParsedUsage {
  rows: UsageRow[];
  skipped: number;
  columns: { date: string; model: string; cost?: string; tokens: string[]; cacheRead?: string };
}

export interface CacheTtl {
  minutes: number;
  hits: number;
  misses: number;
  agreement: number;
}

export interface ModelFactor {
  factor: number;
  samples: number;
  basis: 'cost' | 'tokens';
  actual: number;
  estimated: number;
}

export interface Calibration {
  importedAt: number;
  rangeStart: number;
  rangeEnd: number;
  rowsMatched: number;
  rowsUnmatched: number;
  factors: Record<string, ModelFactor>;
  cacheTtls?: Record<string, CacheTtl>;
}

const MIN_SAMPLES = 2;
const TTL_CANDIDATE_MINUTES = [1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 30, 45, 60];
const MIN_TTL_HITS = 3;
const MIN_TTL_MISSES = 3;
const MIN_TTL_AGREEMENT = 0.7;
const MIN_TTL_ROW_TOKENS = 5_000;
// A first request that re-sends at least this share of the context uncached counts as a cache miss.
const MISS_SHARE = 0.3;
const MIN_FACTOR = 0.1;
const MAX_FACTOR = 10;
const MATCH_BEFORE_MS = 60_000;
const MATCH_AFTER_MS = 10 * 60_000;

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

export function parseNumber(s: string | undefined): number | undefined {
  const m = s?.replace(/[,$\s]/g, '').match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : undefined;
}

export function parseTimestamp(s: string | undefined): number | undefined {
  const v = s?.trim();
  if (!v) return undefined;
  if (/^\d{13}$/.test(v)) return Number(v);
  if (/^\d{10}$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

export function parseUsageCsv(text: string): ParsedUsage {
  const table = parseCsv(text.replace(/^\uFEFF/, ''));
  const headerIndex = table.findIndex(
    (r) => r.some((h) => /date|time/i.test(h)) && r.some((h) => /model/i.test(h)),
  );
  if (headerIndex < 0) throw new Error('No header row with a date column and a model column was found.');
  const header = table[headerIndex].map((h) => h.trim());
  const find = (re: RegExp, exclude?: RegExp) => header.findIndex((h) => re.test(h) && !(exclude && exclude.test(h)));

  const dateCol = find(/^(date|time|timestamp)|date/i);
  const modelCol = find(/model/i);
  const costCol = find(/cost|charged|amount|price|usd/i, /token/i);
  const totalTokensCol = find(/total.*token/i);
  const uncachedCol = find(/(w\/o|without|no)\s*cache|uncached/i);
  const cacheWriteCol = find(/cache\s*write/i, /(w\/o|without|no)\s*cache/i);
  const cacheReadCol = find(/cache\s*read/i);
  const optional = (r: string[], i: number) => (i >= 0 ? parseNumber(r[i]) : undefined);
  const tokenCols =
    totalTokensCol >= 0
      ? [totalTokensCol]
      : header.map((h, i) => (/token|input|output|cache/i.test(h) && !/cost|\$/i.test(h) ? i : -1)).filter((i) => i >= 0);

  const rows: UsageRow[] = [];
  let skipped = 0;
  for (const r of table.slice(headerIndex + 1)) {
    const ts = parseTimestamp(r[dateCol]);
    const model = r[modelCol]?.trim();
    if (ts === undefined || !model) {
      skipped++;
      continue;
    }
    const tokenValues = tokenCols.map((i) => parseNumber(r[i])).filter((n): n is number => n !== undefined);
    rows.push({
      ts,
      model,
      costUsd: optional(r, costCol),
      totalTokens: tokenValues.length ? tokenValues.reduce((a, b) => a + b, 0) : undefined,
      cacheWriteTokens: optional(r, cacheWriteCol),
      uncachedInputTokens: optional(r, uncachedCol),
      cacheReadTokens: optional(r, cacheReadCol),
    });
  }
  return {
    rows,
    skipped,
    columns: {
      date: header[dateCol],
      model: header[modelCol],
      cost: costCol >= 0 ? header[costCol] : undefined,
      tokens: tokenCols.map((i) => header[i]),
      cacheRead: cacheReadCol >= 0 ? header[cacheReadCol] : undefined,
    },
  };
}

export function flattenTurns(estimates: ChatEstimate[]): TurnEstimate[] {
  const out: TurnEstimate[] = [];
  const walk = (e: ChatEstimate) => {
    out.push(...e.turns.filter((t) => !t.inherited && t.startMs !== undefined && t.calls.length > 0));
    e.subagents.forEach(walk);
  };
  estimates.forEach(walk);
  return out;
}

function distance(ts: number, t: TurnEstimate): number {
  const start = t.startMs!;
  const end = t.endMs ?? start;
  if (ts < start - MATCH_BEFORE_MS || ts > end + MATCH_AFTER_MS) return Infinity;
  if (ts < start) return start - ts;
  if (ts > end) return ts - end;
  return 0;
}

function matchRows(
  rows: UsageRow[],
  turns: TurnEstimate[],
  overrides: Record<string, Partial<Price>>,
): { matched: Map<TurnEstimate, UsageRow[]>; unmatched: number } {
  const matched = new Map<TurnEstimate, UsageRow[]>();
  let unmatched = 0;
  for (const row of rows) {
    const key = lookupPrice(row.model, overrides).key;
    let best: TurnEstimate | undefined;
    let bestDistance = Infinity;
    for (const t of turns) {
      if (t.priceKey !== key) continue;
      const d = distance(row.ts, t);
      if (d < bestDistance) {
        best = t;
        bestDistance = d;
      }
    }
    if (!best) {
      unmatched++;
      continue;
    }
    matched.set(best, [...(matched.get(best) ?? []), row]);
  }
  return { matched, unmatched };
}

// Share of the turn's first request that was not served from cache. Providers that bill cache
// writes report a miss as a write of the whole context; the others report it as uncached input.
function missShare(t: TurnEstimate, row: UsageRow, billsCacheWrite: boolean): number | undefined {
  if (row.cacheReadTokens === undefined) return undefined;
  const write = row.cacheWriteTokens ?? 0;
  const uncached = row.uncachedInputTokens ?? 0;
  const total = write + uncached + row.cacheReadTokens;
  if (total < MIN_TTL_ROW_TOKENS) return undefined;
  if (billsCacheWrite && row.cacheWriteTokens !== undefined && t.startContext > 0) return Math.min(1, write / t.startContext);
  return (write + uncached) / total;
}

// Picks, per model, the cache lifetime that best separates turns whose first request hit the
// cache from those that missed it, using how long the chat was idle before each turn.
export function learnCacheTtls(
  rows: UsageRow[],
  turns: TurnEstimate[],
  overrides: Record<string, Partial<Price>> = {},
): Record<string, CacheTtl> {
  const samples = new Map<string, { idleMs: number; miss: boolean }[]>();
  for (const [t, rs] of matchRows(rows, turns, overrides).matched) {
    if (t.idleMs === undefined) continue;
    const first = rs.reduce((a, b) => (b.ts < a.ts ? b : a));
    const share = missShare(t, first, lookupPrice(t.priceKey, overrides).price.cacheWrite !== undefined);
    if (share === undefined) continue;
    samples.set(t.priceKey, [...(samples.get(t.priceKey) ?? []), { idleMs: t.idleMs, miss: share >= MISS_SHARE }]);
  }

  const out: Record<string, CacheTtl> = {};
  for (const [key, xs] of samples) {
    const misses = xs.filter((x) => x.miss).length;
    const hits = xs.length - misses;
    if (hits < MIN_TTL_HITS || misses < MIN_TTL_MISSES) continue;
    let best = { minutes: 0, agree: -1 };
    for (const minutes of TTL_CANDIDATE_MINUTES) {
      const agree = xs.filter((x) => x.miss === x.idleMs >= minutes * 60_000).length;
      if (agree >= best.agree) best = { minutes, agree };
    }
    const agreement = best.agree / xs.length;
    if (agreement >= MIN_TTL_AGREEMENT) out[key] = { minutes: best.minutes, hits, misses, agreement };
  }
  return out;
}

// How unevenly the estimates track the bill across one model's turns, ignoring overall scale:
// the mean absolute deviation of log(actual / estimated). Lower means a better shape of estimate.
export function fitError(
  rows: UsageRow[],
  turns: TurnEstimate[],
  key: string,
  overrides: Record<string, Partial<Price>> = {},
): number | undefined {
  const logs: number[] = [];
  for (const [t, rs] of matchRows(rows, turns, overrides).matched) {
    const actual = rs.reduce((a, r) => a + (r.costUsd ?? 0), 0);
    if (t.priceKey === key && actual > 0 && t.rawCostUsd > 0) logs.push(Math.log(actual / t.rawCostUsd));
  }
  if (logs.length < MIN_SAMPLES) return undefined;
  const mean = logs.reduce((a, b) => a + b, 0) / logs.length;
  return logs.reduce((a, l) => a + Math.abs(l - mean), 0) / logs.length;
}

// Estimates passed in must be uncalibrated, so the factor compares raw estimates with the bill.
export function calibrate(
  rows: UsageRow[],
  turns: TurnEstimate[],
  overrides: Record<string, Partial<Price>> = {},
  cacheTtls: Record<string, CacheTtl> = {},
): Calibration {
  const { matched, unmatched } = matchRows(rows, turns, overrides);

  const byKey = new Map<string, { turns: number; actualUsd: number; estUsd: number; actualTok: number; estTok: number; costRows: number }>();
  for (const [t, rs] of matched) {
    const acc = byKey.get(t.priceKey) ?? { turns: 0, actualUsd: 0, estUsd: 0, actualTok: 0, estTok: 0, costRows: 0 };
    acc.turns++;
    acc.estUsd += t.rawCostUsd;
    acc.estTok += t.freshTokens + t.cachedTokens + t.outputTokens;
    for (const r of rs) {
      if (r.costUsd !== undefined && r.costUsd > 0) {
        acc.actualUsd += r.costUsd;
        acc.costRows++;
      }
      acc.actualTok += r.totalTokens ?? 0;
    }
    byKey.set(t.priceKey, acc);
  }

  const factors: Record<string, ModelFactor> = {};
  for (const [key, a] of byKey) {
    if (a.turns < MIN_SAMPLES) continue;
    const useCost = a.costRows > 0 && a.estUsd > 0;
    const actual = useCost ? a.actualUsd : a.actualTok;
    const estimated = useCost ? a.estUsd : a.estTok;
    if (!(actual > 0 && estimated > 0)) continue;
    factors[key] = {
      factor: Math.min(MAX_FACTOR, Math.max(MIN_FACTOR, actual / estimated)),
      samples: a.turns,
      basis: useCost ? 'cost' : 'tokens',
      actual,
      estimated,
    };
  }

  const rangeStart = rows.reduce((m, r) => Math.min(m, r.ts), Infinity);
  const rangeEnd = rows.reduce((m, r) => Math.max(m, r.ts), 0);
  return {
    importedAt: Date.now(),
    rangeStart: rows.length ? rangeStart : 0,
    rangeEnd,
    rowsMatched: rows.length - unmatched,
    rowsUnmatched: unmatched,
    factors,
    cacheTtls,
  };
}

export function factorMap(c: Calibration | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(c?.factors ?? {})) out[k] = v.factor;
  return out;
}

export function ttlMap(ttls: Record<string, CacheTtl> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(ttls ?? {})) out[k] = v.minutes * 60_000;
  return out;
}
