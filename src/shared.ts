import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CacheTtl,
  Calibration,
  calibrate,
  factorMap,
  fitError,
  flattenTurns,
  learnCacheTtls,
  ParsedUsage,
  parseUsageCsv,
  ttlMap,
} from './calibration';
import { Db, defaultDatabasePath } from './db';
import { DEFAULT_OPTIONS, EstimateOptions } from './estimate';
import { Meter } from './meter';
import { Price } from './pricing';
import { listChats } from './store';

export const SHARED_DIR = path.join(os.homedir(), '.cursor-cost-meter');
const CONFIG_FILE = path.join(SHARED_DIR, 'config.json');
const CALIBRATION_FILE = path.join(SHARED_DIR, 'calibration.json');
const DAY_MS = 24 * 60 * 60 * 1000;

// Settings for the menu bar and command line. The extension maps its Cursor settings onto the same shape.
export interface SharedConfig {
  cacheTtlMinutes?: number;
  charsPerToken?: number;
  teamTokenRate?: boolean;
  priceOverrides?: Record<string, Partial<Price>>;
  databasePath?: string;
  recentChats?: number;
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function readConfig(): SharedConfig {
  return readJson<SharedConfig>(CONFIG_FILE) ?? {};
}

export function databasePath(cfg: SharedConfig): string {
  return cfg.databasePath || defaultDatabasePath();
}

export function readCalibration(): Calibration | undefined {
  return readJson<Calibration>(CALIBRATION_FILE);
}

// Written via rename so a concurrent reader never sees a half-written file.
export function writeCalibration(c: Calibration): void {
  fs.mkdirSync(SHARED_DIR, { recursive: true });
  const tmp = `${CALIBRATION_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2));
  fs.renameSync(tmp, CALIBRATION_FILE);
}

export function clearCalibration(): void {
  fs.rmSync(CALIBRATION_FILE, { force: true });
}

export function optionsFromConfig(cfg: SharedConfig, calibration: Calibration | undefined): EstimateOptions {
  return {
    cacheTtlMs: cfg.cacheTtlMinutes === undefined ? DEFAULT_OPTIONS.cacheTtlMs : Math.max(0, cfg.cacheTtlMinutes) * 60_000,
    cacheTtlByModel: ttlMap(calibration?.cacheTtls),
    charsPerToken: Math.max(1, cfg.charsPerToken ?? DEFAULT_OPTIONS.charsPerToken),
    teamTokenRate: cfg.teamTokenRate ?? DEFAULT_OPTIONS.teamTokenRate,
    priceOverrides: cfg.priceOverrides ?? DEFAULT_OPTIONS.priceOverrides,
    factors: factorMap(calibration),
  };
}

export interface ImportResult {
  parsed: ParsedUsage;
  calibration: Calibration;
}

// Calibration compares raw estimates with the bill, so it uses its own uncalibrated meters. Cache
// lifetimes are learned first (idle gaps don't depend on them) and kept only for models where they
// make the estimates track the bill more closely; the factors are then fitted with them applied.
export function importUsageCsv(db: Db, csvText: string, options: EstimateOptions): ImportResult {
  const parsed = parseUsageCsv(csvText);
  if (!parsed.rows.length) throw new Error(`No usable rows. Columns found: ${JSON.stringify(parsed.columns)}`);
  const { rows } = parsed;
  const overrides = options.priceOverrides;
  const since = rows.reduce((m, r) => Math.min(m, r.ts), Infinity) - DAY_MS;
  const chats = listChats(db, { limit: 5000, since });
  const turnsWith = (cacheTtls: Record<string, CacheTtl>) => {
    const meter = new Meter({ ...options, factors: {}, cacheTtlByModel: ttlMap(cacheTtls) });
    return flattenTurns(chats.flatMap((c) => meter.estimate(db, c) ?? []));
  };

  const defaultTurns = turnsWith({});
  const learned = learnCacheTtls(rows, defaultTurns, overrides);
  if (!Object.keys(learned).length) return { parsed, calibration: calibrate(rows, defaultTurns, overrides) };
  const learnedTurns = turnsWith(learned);
  const cacheTtls: Record<string, CacheTtl> = {};
  for (const [key, ttl] of Object.entries(learned)) {
    const before = fitError(rows, defaultTurns, key, overrides);
    const after = fitError(rows, learnedTurns, key, overrides);
    if (before !== undefined && after !== undefined && after < before) cacheTtls[key] = ttl;
  }
  const keptCount = Object.keys(cacheTtls).length;
  const turns =
    keptCount === 0 ? defaultTurns : keptCount === Object.keys(learned).length ? learnedTurns : turnsWith(cacheTtls);
  return { parsed, calibration: calibrate(rows, turns, overrides, cacheTtls) };
}
