import { ChatEstimate, TurnEstimate } from './estimate';
import { lookupPrice, Price } from './pricing';

export interface UsageRow {
  ts: number;
  model: string;
  costUsd?: number;
  totalTokens?: number;
}

export interface ParsedUsage {
  rows: UsageRow[];
  skipped: number;
  columns: { date: string; model: string; cost?: string; tokens: string[] };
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
}

const MIN_SAMPLES = 2;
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
      costUsd: costCol >= 0 ? parseNumber(r[costCol]) : undefined,
      totalTokens: tokenValues.length ? tokenValues.reduce((a, b) => a + b, 0) : undefined,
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

// Estimates passed in must be uncalibrated, so the factor compares raw estimates with the bill.
export function calibrate(
  rows: UsageRow[],
  turns: TurnEstimate[],
  overrides: Record<string, Partial<Price>> = {},
): Calibration {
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
  };
}

export function factorMap(c: Calibration | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(c?.factors ?? {})) out[k] = v.factor;
  return out;
}
