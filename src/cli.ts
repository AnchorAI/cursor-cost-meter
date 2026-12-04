import * as fs from 'node:fs';
import { calibrate, flattenTurns, parseUsageCsv } from './calibration';
import { defaultDatabasePath, openDb } from './db';
import { DEFAULT_OPTIONS, EstimateOptions } from './estimate';
import { breakdownMarkdown, costLine, usd } from './format';
import { Meter } from './meter';
import { getChatSummary, listChats } from './store';

const DAY_MS = 24 * 60 * 60 * 1000;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function main(): void {
  const db = openDb(arg('db') ?? defaultDatabasePath());
  const options: EstimateOptions = { ...DEFAULT_OPTIONS, teamTokenRate: process.argv.includes('--team') };
  const meter = new Meter(options);
  try {
    const chatId = arg('chat');
    const csv = arg('csv');
    if (chatId) {
      const summary = getChatSummary(db, chatId);
      if (!summary) throw new Error(`No chat ${chatId}`);
      const e = meter.estimate(db, summary);
      console.log(e ? breakdownMarkdown(e) : 'No data for this chat.');
    } else if (csv) {
      const parsed = parseUsageCsv(fs.readFileSync(csv, 'utf8'));
      console.log(`Columns: ${JSON.stringify(parsed.columns)}; ${parsed.rows.length} rows, ${parsed.skipped} skipped.`);
      const since = parsed.rows.reduce((m, r) => Math.min(m, r.ts), Infinity) - DAY_MS;
      const estimates = listChats(db, { limit: 2000, since }).flatMap((c) => meter.estimate(db, c) ?? []);
      const result = calibrate(parsed.rows, flattenTurns(estimates));
      console.log(JSON.stringify(result, null, 2));
    } else {
      const limit = Number(arg('limit') ?? 15);
      let billed = 0;
      let pool = 0;
      for (const c of listChats(db, { limit })) {
        const e = meter.estimate(db, c);
        if (!e) continue;
        billed += e.billedUsd;
        pool += e.includedUsd;
        const when = new Date(c.lastUpdatedAt).toISOString().slice(0, 16).replace('T', ' ');
        console.log(
          `${when}  ${costLine(e).padEnd(24)} ${String(e.turns.length).padStart(3)} turns ${String(e.modelCalls).padStart(4)} calls  ${c.name}  [${c.id}]`,
        );
      }
      console.log(`\nListed chats: billed ≈ ${usd(billed)}, included pool ≈ ${usd(pool)}`);
    }
  } finally {
    db.close();
  }
}

main();
