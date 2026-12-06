import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Calibration, calibrate, factorMap, flattenTurns, ParsedUsage, parseUsageCsv } from './calibration';
import { Db } from './db';
import { ChatEstimate, DEFAULT_OPTIONS, EstimateOptions } from './estimate';
import { Meter } from './meter';
import { Price } from './pricing';
import { listChats } from './store';

export const SHARED_DIR = path.join(os.homedir(), '.cursor-cost-meter');
const CONFIG_FILE = path.join(SHARED_DIR, 'config.json');
const CALIBRATION_FILE = path.join(SHARED_DIR, 'calibration.json');
const DAY_MS = 24 * 60 * 60 * 1000;

// Settings for the menu bar and command line. The extension reads its own settings from Cursor.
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
  } catch {
    return undefined;
  }
}

export function readConfig(): SharedConfig {
  return readJson<SharedConfig>(CONFIG_FILE) ?? {};
}

export function readCalibration(): Calibration | undefined {
  return readJson<Calibration>(CALIBRATION_FILE);
}

export function writeCalibration(c: Calibration | undefined): void {
  if (!c) {
    fs.rmSync(CALIBRATION_FILE, { force: true });
    return;
  }
  fs.mkdirSync(SHARED_DIR, { recursive: true });
  fs.writeFileSync(CALIBRATION_FILE, JSON.stringify(c, null, 2));
}

export function optionsFromConfig(cfg: SharedConfig, calibration = readCalibration()): EstimateOptions {
  return {
    cacheTtlMs: (cfg.cacheTtlMinutes ?? DEFAULT_OPTIONS.cacheTtlMs / 60_000) * 60_000,
    charsPerToken: cfg.charsPerToken ?? DEFAULT_OPTIONS.charsPerToken,
    teamTokenRate: cfg.teamTokenRate ?? DEFAULT_OPTIONS.teamTokenRate,
    priceOverrides: cfg.priceOverrides ?? {},
    factors: factorMap(calibration),
  };
}

export interface ImportResult {
  parsed: ParsedUsage;
  calibration: Calibration;
}

// Calibration compares raw estimates with the bill, so it uses its own uncalibrated meter.
export function importUsageCsv(db: Db, csvText: string, options: EstimateOptions): ImportResult {
  const parsed = parseUsageCsv(csvText);
  if (!parsed.rows.length) throw new Error(`No usable rows. Columns found: ${JSON.stringify(parsed.columns)}`);
  const since = parsed.rows.reduce((m, r) => Math.min(m, r.ts), Infinity) - DAY_MS;
  const meter = new Meter({ ...options, factors: {} });
  const estimates: ChatEstimate[] = listChats(db, { limit: 5000, since }).flatMap((c) => meter.estimate(db, c) ?? []);
  return { parsed, calibration: calibrate(parsed.rows, flattenTurns(estimates), options.priceOverrides) };
}
