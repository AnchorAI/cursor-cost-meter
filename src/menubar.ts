import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Calibration } from './calibration';
import { Db, openDb } from './db';
import { ChatEstimate, splitCost } from './estimate';
import { breakdownHtml, calibrationLine, costLine, ESTIMATE_METHOD_NOTE, factorSummary, usd } from './format';
import { Meter } from './meter';
import {
  clearCalibration,
  databasePath,
  importUsageCsv,
  optionsFromConfig,
  readCalibration,
  readConfig,
  SHARED_DIR,
  SharedConfig,
  writeCalibration,
} from './shared';
import { getChatSummary, listChats } from './store';

const DASHBOARD_URL = 'https://grok.com/dashboard/usage';
const PLUGIN_FILE = 'cursor-cost.10s.sh';
const SWIFTBAR_DOMAIN = 'com.ameba.SwiftBar';
const NAME_LENGTH = 48;
const MAX_TURNS_SHOWN = 12;
const DEFAULT_RECENT_CHATS = 15;
const MAX_CHATS_TODAY = 500;

interface Context {
  db: Db;
  cfg: SharedConfig;
  calibration: Calibration | undefined;
  meter: Meter;
}

function clean(s: string): string {
  return s.replace(/[|\r\n]+/g, ' ').replace(/^-+/, '–');
}

function quote(s: string): string {
  return `"${s.replace(/"/g, '\\"')}"`;
}

// SwiftBar runs an action as `bash=<program> param1=... paramN=...`.
function action(...args: string[]): string {
  const params = ['--no-warnings', __filename, ...args].map((a, i) => `param${i + 1}=${quote(a)}`).join(' ');
  return `bash=${quote(process.execPath)} ${params} terminal=false`;
}

function sumSince(e: ChatEstimate, since: number): { billed: number; pool: number } {
  const total = splitCost(e.turns.filter((t) => (t.startMs ?? 0) >= since));
  for (const s of e.subagents) {
    const sub = sumSince(s, since);
    total.billed += sub.billed;
    total.pool += sub.pool;
  }
  return total;
}

// SwiftBar can render submenu-only items as disabled after an in-place refresh; an action keeps them enabled.
function chatLine(e: ChatEstimate, prefix: string): string {
  return `${prefix}${clean(e.chat.name)}   ${costLine(e)} | length=${NAME_LENGTH + 24} ${action('--details', e.chat.id)}`;
}

function chatMenu(e: ChatEstimate, latest: boolean): string[] {
  const lines = [chatLine(e, latest ? '● ' : '')];
  const active = e.turns.filter((t) => t.calls.length > 0);
  const shown = active.slice(-MAX_TURNS_SHOWN);
  const earlier = active.slice(0, active.length - shown.length);
  if (earlier.length) {
    const { billed, pool } = splitCost(earlier);
    lines.push(`--${earlier.length} earlier turns   ${usd(billed + pool)} | color=gray`);
  }
  for (const t of shown) {
    const model = `${t.model}${t.included ? ' · pool' : ''}${t.knownPrice ? '' : ' · no price'}`;
    const calls = `${t.calls.length} call${t.calls.length === 1 ? '' : 's'}`;
    const shared = t.inherited ? ' (shared) | color=gray' : '';
    lines.push(`--Turn ${t.index} · ${clean(model)} · ${calls}   ${usd(t.costUsd)}${shared}`);
  }
  for (const s of e.subagents) lines.push(chatLine(s, '--Subagent: '));
  lines.push('-----', `--Open breakdown | ${action('--details', e.chat.id)}`);
  return lines;
}

// Kept short: on notched MacBooks, wide menu-bar items are the first to be hidden.
function menuTitle(e: ChatEstimate): string {
  if (e.billedUsd > 0 || e.includedUsd === 0) return usd(e.billedUsd);
  return `${usd(e.includedUsd)} pool`;
}

function render({ db, cfg, calibration, meter }: Context): string[] {
  const limit = cfg.recentChats ?? DEFAULT_RECENT_CHATS;
  const todayStart = new Date().setHours(0, 0, 0, 0);
  const todaysChats = listChats(db, { limit: MAX_CHATS_TODAY, since: todayStart });
  const recentChats = todaysChats.length >= limit ? todaysChats.slice(0, limit) : listChats(db, { limit });
  const estimates = recentChats.flatMap((c) => meter.estimate(db, c) ?? []).filter((e) => e.turns.length > 0);
  const today = { billed: 0, pool: 0 };
  for (const c of todaysChats) {
    const e = meter.estimate(db, c);
    if (!e) continue;
    const sum = sumSince(e, todayStart);
    today.billed += sum.billed;
    today.pool += sum.pool;
  }

  const latest = estimates[0];
  const lines = [`${latest ? menuTitle(latest) : '—'} | sfimage=creditcard`, '---'];
  if (!latest) lines.push('No Cursor chats yet');
  estimates.forEach((e, i) => lines.push(...chatMenu(e, i === 0)));
  lines.push(
    '---',
    `Today: ≈ ${usd(today.billed)} billed + ${usd(today.pool)} pool`,
    `${calibrationLine(calibration)} | color=gray`,
    `Import usage CSV… | ${action('--import-dialog')} refresh=true`,
  );
  if (calibration) lines.push(`Reset calibration | ${action('--reset-calibration')} refresh=true`);
  lines.push(`Open usage dashboard | href=${DASHBOARD_URL}`, 'Refresh | refresh=true');
  lines.push('Estimates from local chat records, not your bill | color=gray size=11');
  return lines;
}

function osascript(script: string): string {
  return execFileSync('osascript', ['-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function notify(message: string): void {
  osascript(`display notification ${JSON.stringify(message)} with title "Cursor Cost Meter"`);
}

function showDetails({ db, calibration, meter }: Context, id: string): void {
  const summary = getChatSummary(db, id);
  if (!summary) throw new Error(`No chat ${id}`);
  const estimate = meter.estimate(db, summary);
  if (!estimate) throw new Error(`No data for chat ${id}`);
  const dir = path.join(SHARED_DIR, 'details');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.html`);
  fs.writeFileSync(file, breakdownHtml(estimate, [calibrationLine(calibration), ESTIMATE_METHOD_NOTE]));
  execFileSync('open', [file]);
}

function chooseCsv(): string | undefined {
  try {
    return osascript('POSIX path of (choose file with prompt "Usage CSV exported from the usage dashboard" of type {"csv", "public.comma-separated-values-text"})');
  } catch (err) {
    // osascript reports "User canceled. (-128)" when the dialog is dismissed.
    if (String((err as { stderr?: unknown }).stderr ?? '').includes('-128')) return undefined;
    throw err;
  }
}

function importDialog({ db, cfg }: Context): void {
  const file = chooseCsv();
  if (!file) return;
  const { parsed, calibration } = importUsageCsv(db, fs.readFileSync(file, 'utf8'), optionsFromConfig(cfg, undefined));
  if (!Object.keys(calibration.factors).length) {
    notify(`No model had two matched turns (${calibration.rowsMatched} of ${parsed.rows.length} rows matched). Columns: ${parsed.columns.date}, ${parsed.columns.model}, ${parsed.columns.cost ?? 'no cost column'}.`);
    return;
  }
  writeCalibration(calibration);
  notify(`Calibrated: ${factorSummary(calibration)}`);
}

function install(): void {
  let pluginDir = '';
  try {
    pluginDir = execFileSync('defaults', ['read', SWIFTBAR_DOMAIN, 'PluginDirectory'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    pluginDir = path.join(SHARED_DIR, 'swiftbar-plugins');
    execFileSync('defaults', ['write', SWIFTBAR_DOMAIN, 'PluginDirectory', pluginDir]);
  }
  fs.mkdirSync(pluginDir, { recursive: true });
  const plugin = path.join(pluginDir, PLUGIN_FILE);
  fs.writeFileSync(
    plugin,
    [
      '#!/bin/bash',
      '# <swiftbar.title>Cursor Cost Meter</swiftbar.title>',
      '# <swiftbar.refreshOnOpen>true</swiftbar.refreshOnOpen>',
      '# <swiftbar.hideAbout>true</swiftbar.hideAbout>',
      '# <swiftbar.hideRunInTerminal>true</swiftbar.hideRunInTerminal>',
      `exec ${quote(process.execPath)} --no-warnings ${quote(__filename)}`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  console.log(`Installed ${plugin}`);
  execFileSync('open', ['-a', 'SwiftBar']);
  execFileSync('open', ['-g', 'swiftbar://refreshallplugins']);
}

function main(): void {
  const args = process.argv.slice(2);
  if (args[0] === '--install') return install();
  if (args[0] === '--reset-calibration') return clearCalibration();

  let db: Db | undefined;
  try {
    const cfg = readConfig();
    const calibration = readCalibration();
    db = openDb(databasePath(cfg));
    const ctx: Context = { db, cfg, calibration, meter: new Meter(optionsFromConfig(cfg, calibration)) };
    if (args[0] === '--details') return showDetails(ctx, args[1]);
    if (args[0] === '--import-dialog') return importDialog(ctx);
    console.log(render(ctx).join('\n'));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (args.length) notify(message);
    else console.log(`⚠︎ | sfimage=exclamationmark.triangle\n---\n${clean(message)}`);
  } finally {
    db?.close();
  }
}

main();
