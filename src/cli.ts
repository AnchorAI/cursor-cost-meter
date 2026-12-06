import * as fs from 'node:fs';
import { openDb } from './db';
import { breakdownMarkdown, costLine, usd } from './format';
import { Meter } from './meter';
import { databasePath, importUsageCsv, optionsFromConfig, readCalibration, readConfig, writeCalibration } from './shared';
import { getChatSummary, listChats } from './store';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function main(): void {
  const cfg = readConfig();
  if (process.argv.includes('--team')) cfg.teamTokenRate = true;
  const db = openDb(arg('db') ?? databasePath(cfg));
  const options = optionsFromConfig(cfg, readCalibration());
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
      const { parsed, calibration } = importUsageCsv(db, fs.readFileSync(csv, 'utf8'), options);
      console.log(`Columns: ${JSON.stringify(parsed.columns)}; ${parsed.rows.length} rows, ${parsed.skipped} skipped.`);
      console.log(JSON.stringify(calibration, null, 2));
      if (Object.keys(calibration.factors).length) {
        writeCalibration(calibration);
        console.log('Saved; the extension and the menu bar now use these factors.');
      }
    } else {
      const limit = Number(arg('limit') ?? cfg.recentChats ?? 15);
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
