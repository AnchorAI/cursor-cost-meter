import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calibrate, learnCacheTtls, parseCsv, parseNumber, parseUsageCsv } from '../src/calibration';
import { TurnEstimate } from '../src/estimate';

test('CSV parser handles quotes, embedded commas, and CRLF', () => {
  assert.deepEqual(parseCsv('a,"b,c","d ""e"""\r\n1,2,3\r\n'), [
    ['a', 'b,c', 'd "e"'],
    ['1', '2', '3'],
  ]);
});

test('money cells with labels still parse', () => {
  assert.equal(parseNumber('$0.42 Included'), 0.42);
  assert.equal(parseNumber('1,234.5'), 1234.5);
  assert.equal(parseNumber('Included'), undefined);
});

test('usage CSV columns are detected by name', () => {
  const csv = [
    'Date,Kind,Model,Max Mode,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost',
    '"2026-12-04T16:59:52.000Z","Usage-based","claude-opus-5-5","No","5000","100","60000","900","66000","$0.31"',
    '"2026-12-04T17:05:00.000Z","Included","grok-4.7","No","0","2000","40000","500","42500","Included"',
  ].join('\n');
  const parsed = parseUsageCsv(csv);
  assert.equal(parsed.columns.cost, 'Cost');
  assert.deepEqual(parsed.columns.tokens, ['Total Tokens']);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0].costUsd, 0.31);
  assert.equal(parsed.rows[1].costUsd, undefined);
  assert.equal(parsed.rows[1].totalTokens, 42500);
  assert.equal(parsed.columns.cacheRead, 'Cache Read');
  assert.equal(parsed.rows[0].cacheWriteTokens, 5000);
  assert.equal(parsed.rows[0].uncachedInputTokens, 100);
  assert.equal(parsed.rows[0].cacheReadTokens, 60000);
});

function turn(priceKey: string, startMs: number, rawCostUsd: number, tokens = 10_000): TurnEstimate {
  return {
    index: 1,
    inherited: false,
    model: priceKey,
    priceKey,
    knownPrice: true,
    included: false,
    fast: false,
    startMs,
    endMs: startMs + 60_000,
    startContext: 0,
    endContext: 0,
    compacted: false,
    calls: [],
    freshTokens: tokens,
    cachedTokens: 0,
    outputTokens: 0,
    rawCostUsd,
    factor: 1,
    costUsd: rawCostUsd,
  };
}

test('calibration compares matched dashboard rows with raw estimates per model', () => {
  const turns = [turn('claude-opus-5-5', 0, 0.1), turn('claude-opus-5-5', 3_600_000, 0.3), turn('grok-4-7', 7_200_000, 0.05)];
  const result = calibrate(
    [
      { ts: 30_000, model: 'claude-opus-5-5', costUsd: 0.12 },
      { ts: 3_630_000, model: 'claude-opus-5-5-thinking', costUsd: 0.36 },
      { ts: 7_230_000, model: 'grok-4.7', costUsd: 0.04 },
      { ts: 99_000_000, model: 'claude-opus-5-5', costUsd: 5 },
    ],
    turns,
  );
  assert.equal(result.rowsUnmatched, 1);
  assert.ok(Math.abs(result.factors['claude-opus-5-5'].factor - 1.2) < 1e-9);
  assert.equal(result.factors['grok-4-7'], undefined, 'one sample is not enough');
});

test('cache lifetime is learned from which idle gaps re-wrote the context', () => {
  const ctx = 200_000;
  const idleMinutes = [0.5, 1, 2, 2.5, 7, 10, 30, 90];
  const turns = idleMinutes.map((m, i) => ({
    ...turn('claude-opus-5-5', i * 10_000_000, 0.1),
    idleMs: m * 60_000,
    startContext: ctx,
  }));
  const rows = turns.map((t, i) => {
    const miss = idleMinutes[i] > 5;
    return {
      ts: t.startMs! + 1000,
      model: 'claude-opus-5-5',
      cacheWriteTokens: miss ? ctx : 2_000,
      uncachedInputTokens: 10,
      cacheReadTokens: miss ? 10_000 : ctx,
    };
  });
  const ttls = learnCacheTtls(rows, turns);
  assert.deepEqual(ttls['claude-opus-5-5'], { minutes: 6, hits: 4, misses: 4, agreement: 1 });
  assert.deepEqual(learnCacheTtls(rows.slice(2, 6), turns), {}, 'too few hits or misses');
});
