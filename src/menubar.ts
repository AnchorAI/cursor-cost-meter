import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Calibration } from './calibration';
import { defaultDatabasePath, Db, openDb } from './db';
import { ChatEstimate } from './estimate';
import { breakdownHtml, costLine, usd } from './format';
import { Meter } from './meter';
import {
  importUsageCsv,
  optionsFromConfig,
  readCalibration,
  readConfig,
  SHARED_DIR,
  writeCalibration,
} from './shared';
import { getChatSummary, listChats } from './store';

const DASHBOARD_URL = 'https://grok.com/dashboard/usage';
const PLUGIN_FILE = 'cursor-cost.10s.sh';
const SWIFTBAR_DOMAIN = 'com.ameba.SwiftBar';
const NAME_LENGTH = 48;
const MAX_TURNS_SHOWN = 12;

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
  let billed = 0;
  let pool = 0;
  for (const t of e.turns) {
    if (t.inherited || (t.startMs ?? 0) < since) continue;
    if (t.included) pool += t.costUsd;
    else billed += t.costUsd;
  }
  for (const s of e.subagents) {
    const sub = sumSince(s, since);
    billed += sub.billed;
    pool += sub.pool;
  }
  return { billed, pool };
}

function chatMenu(e: ChatEstimate, latest: boolean): string[] {
  const lines = [`${latest ? '● ' : ''}${clean(e.chat.name)}   ${costLine(e)} | length=${NAME_LENGTH + 24}`];
  const active = e.turns.filter((t) => t.calls.length > 0);
  const shown = active.slice(-MAX_TURNS_SHOWN);
  const earlier = active.slice(0, active.length - shown.length);
  if (earlier.length) {
    const own = earlier.filter((t) => !t.inherited).reduce((a, t) => a + t.costUsd, 0);
    lines.push(`--${earlier.length} earlier turns   ${usd(own)} | color=gray`);
  }
  for (const t of shown) {
    const model = `${t.model}${t.included ? ' · pool' : ''}${t.knownPrice ? '' : ' · no price'}`;
    const calls = `${t.calls.length} call${t.calls.length === 1 ? '' : 's'}`;
    const shared = t.inherited ? ' (shared)' : '';
    lines.push(`--Turn ${t.index} · ${clean(model)} · ${calls}   ${usd(t.costUsd)}${shared}${t.inherited ? ' | color=gray' : ''}`);
  }
  for (const s of e.subagents) {
    lines.push(`--Subagent: ${clean(s.chat.name)}   ${costLine(s)} | length=${NAME_LENGTH + 24}`);
  }
  lines.push('-----', `--Open breakdown | ${action('--details', e.chat.id)}`);
  return lines;
}

// Kept short: on notched MacBooks, wide menu-bar items are the first to be hidden.
function menuTitle(e: ChatEstimate): string {
  if (e.billedUsd > 0 || e.includedUsd === 0) return usd(e.billedUsd);
  return `${usd(e.includedUsd)} pool`;
}

function calibrationLine(c: Calibration | undefined): string {
  if (!c) return 'Not calibrated';
  const models = Object.entries(c.factors)
    .map(([k, f]) => `${k} ×${f.factor.toFixed(2)}`)
    .join(', ');
  return `Calibrated ${new Date(c.importedAt).toLocaleDateString()}: ${models}`;
}

function render(db: Db): string[] {
  const cfg = readConfig();
  const calibration = readCalibration();
  const meter = new Meter(optionsFromConfig(cfg, calibration));
  const estimates = listChats(db, { limit: cfg.recentChats ?? 15 })
    .flatMap((c) => meter.estimate(db, c) ?? [])
    .filter((e) => e.turns.length > 0);

  const todayStart = new Date().setHours(0, 0, 0, 0);
  const today = listChats(db, { limit: 500, since: todayStart })
    .flatMap((c) => meter.estimate(db, c) ?? [])
    .map((e) => sumSince(e, todayStart))
    .reduce((a, b) => ({ billed: a.billed + b.billed, pool: a.pool + b.pool }), { billed: 0, pool: 0 });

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
  return execFileSync('osascript', ['-e', script], { encoding: 'utf8' }).trim();
}

function notify(message: string): void {
  osascript(`display notification ${JSON.stringify(message)} with title "Cursor Cost Meter"`);
}

function showDetails(db: Db, id: string): void {
  const summary = getChatSummary(db, id);
  if (!summary) throw new Error(`No chat ${id}`);
  const calibration = readCalibration();
  const estimate = new Meter(optionsFromConfig(readConfig(), calibration)).estimate(db, summary);
  if (!estimate) throw new Error(`No data for chat ${id}`);
  const dir = path.join(SHARED_DIR, 'details');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.html`);
  fs.writeFileSync(
    file,
    breakdownHtml(estimate, [
      calibrationLine(calibration),
      'Estimated from local chat records: model calls per agent step, context interpolated between stored snapshots, provider cache reuse within the cache lifetime, output from stored text. Included-pool models show pool consumption, not money.',
    ]),
  );
  execFileSync('open', [file]);
}

function importDialog(db: Db): void {
  let file: string;
  try {
    file = osascript('POSIX path of (choose file with prompt "Usage CSV exported from the Cursor dashboard" of type {"csv", "public.comma-separated-values-text"})');
  } catch {
    return;
  }
  const { parsed, calibration } = importUsageCsv(db, fs.readFileSync(file, 'utf8'), optionsFromConfig(readConfig(), undefined));
  const entries = Object.entries(calibration.factors);
  if (!entries.length) {
    notify(`No model had two matched turns (${calibration.rowsMatched} of ${parsed.rows.length} rows matched). Columns: ${parsed.columns.date}, ${parsed.columns.model}, ${parsed.columns.cost ?? 'no cost column'}.`);
    return;
  }
  writeCalibration(calibration);
  notify(`Calibrated: ${entries.map(([k, f]) => `${k} ×${f.factor.toFixed(2)}`).join(', ')}`);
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
  if (args[0] === '--reset-calibration') return writeCalibration(undefined);

  let db: Db | undefined;
  try {
    db = openDb(readConfig().databasePath ?? defaultDatabasePath());
    if (args[0] === '--details') return showDetails(db, args[1]);
    if (args[0] === '--import-dialog') return importDialog(db);
    console.log(render(db).join('\n'));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (args.length) notify(message);
    else console.log(`⚠︎ | sfimage=exclamationmark.triangle\n---\n${clean(message)}`);
  } finally {
    db?.close();
  }
}

main();
