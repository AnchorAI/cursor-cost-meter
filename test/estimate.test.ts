import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_OPTIONS, estimateChat, segmentCalls } from '../src/estimate';
import { lookupPrice } from '../src/pricing';
import { ChatRecord, Message } from '../src/store';

let seq = 0;
function msg(p: Partial<Message>): Message {
  return {
    bubbleId: `b${seq++}`,
    isUser: false,
    hasThinking: false,
    hasText: false,
    isTool: false,
    hasRow: true,
    textChars: 0,
    thinkingChars: 0,
    argsChars: 0,
    ...p,
  };
}

function record(messages: Message[], extra: Partial<ChatRecord> = {}): ChatRecord {
  return {
    summary: {
      id: 'c1',
      name: 'test',
      createdAt: 0,
      lastUpdatedAt: 0,
      isArchived: false,
      isSubagent: false,
      wasMoved: false,
    },
    modelName: 'claude-opus-5-5',
    modelParams: {},
    maxMode: false,
    subagentIds: [],
    messages,
    predecessorIds: [],
    ...extra,
  };
}

test('thinking after content and text after tools start new model calls', () => {
  const calls = segmentCalls([
    msg({ hasThinking: true, thinkingChars: 400 }),
    msg({ hasText: true, textChars: 100 }),
    msg({ isTool: true, toolCallId: 'toolu_a', startedAtMs: 1000, completedAtMs: 1100 }),
    msg({ hasThinking: true, thinkingChars: 200 }),
    msg({ isTool: true, toolCallId: 'toolu_b', startedAtMs: 2000, completedAtMs: 2500 }),
    msg({ isTool: true, toolCallId: 'toolu_c', startedAtMs: 2100, completedAtMs: 2600 }),
    msg({ hasText: true, textChars: 800 }),
  ]);
  assert.deepEqual(
    calls.map((c) => c.length),
    [3, 3, 1],
  );
});

test('xAI parallel tool calls share a response group', () => {
  const g = '0123abcd-0000-1111-2222-333344445555';
  const h = '9999abcd-0000-1111-2222-333344445555';
  const calls = segmentCalls([
    msg({ isTool: true, toolCallId: `call-${g}-0\nfc_x`, startedAtMs: 0, completedAtMs: 10 }),
    msg({ isTool: true, toolCallId: `call-${g}-1\nfc_y`, startedAtMs: 5000, completedAtMs: 6000 }),
    msg({ isTool: true, toolCallId: `call-${h}-0\nfc_z`, startedAtMs: 7000, completedAtMs: 8000 }),
  ]);
  assert.deepEqual(
    calls.map((c) => c.length),
    [2, 1],
  );
});

test('second call reuses the cache; a long pause or model switch does not', () => {
  const t0 = 1_000_000;
  const e = estimateChat(
    record(
      [
        msg({ isUser: true, textChars: 40, modelName: 'claude-opus-5-5', contextTokensAtCreation: 10_000, startedAtMs: t0 }),
        msg({ isTool: true, toolCallId: 'toolu_1', argsChars: 40, startedAtMs: t0 + 1000, completedAtMs: t0 + 2000 }),
        msg({ hasText: true, textChars: 400, startedAtMs: t0 + 3000 }),
        msg({ isUser: true, textChars: 40, modelName: 'claude-opus-5-5', contextTokensAtCreation: 20_000, startedAtMs: t0 + 60 * 60_000 }),
        msg({ hasText: true, textChars: 400, startedAtMs: t0 + 60 * 60_000 + 1000 }),
        msg({ isUser: true, textChars: 40, modelName: 'gpt-6-2-sol', contextTokensAtCreation: 22_000, startedAtMs: t0 + 60 * 60_000 + 5000 }),
        msg({ hasText: true, textChars: 400, startedAtMs: t0 + 60 * 60_000 + 6000 }),
      ],
      { contextTokensUsed: 23_000 },
    ),
  );
  const [first, second, third] = e.turns;
  assert.equal(first.calls.length, 2);
  assert.equal(first.calls[0].cachedTokens, 0);
  assert.ok(first.calls[1].cachedTokens > 0, 'second call in a turn reads the cache');
  assert.equal(second.calls[0].cachedTokens, 0, 'an hour later the cache has expired');
  assert.equal(third.calls[0].cachedTokens, 0, 'a different model has no cache');
  assert.equal(third.priceKey, 'gpt-6-2-sol');
  assert.equal(first.idleMs, undefined);
  assert.equal(second.idleMs, 60 * 60_000 + 1000 - 3000);
  assert.equal(third.idleMs, undefined, 'idle time is only measured against the same model');
  assert.ok(e.billedUsd > 0);
  assert.equal(e.includedUsd, 0);
});

test('a learned per-model cache lifetime overrides the default', () => {
  const t0 = 1_000_000;
  const chat = record([
    msg({ isUser: true, textChars: 40, modelName: 'claude-opus-5-5', contextTokensAtCreation: 10_000, startedAtMs: t0 }),
    msg({ hasText: true, textChars: 400, startedAtMs: t0 + 1000 }),
    msg({ isUser: true, textChars: 40, modelName: 'claude-opus-5-5', contextTokensAtCreation: 12_000, startedAtMs: t0 + 8 * 60_000 }),
    msg({ hasText: true, textChars: 400, startedAtMs: t0 + 8 * 60_000 + 1000 }),
  ]);
  assert.equal(estimateChat(chat).turns[1].calls[0].cachedTokens, 0, 'default 5 minutes has expired after 8');
  const learned = estimateChat(chat, { ...DEFAULT_OPTIONS, cacheTtlByModel: { 'claude-opus-5-5': 10 * 60_000 } });
  assert.ok(learned.turns[1].calls[0].cachedTokens > 0);
});

test('a turn compacted to fit the context window is not priced at the old size', () => {
  const t0 = 1_000_000;
  const e = estimateChat(
    record(
      [
        msg({ isUser: true, textChars: 40, modelName: 'grok-4.7', contextTokensAtCreation: 300_000, startedAtMs: t0 }),
        msg({ isTool: true, toolCallId: 'toolu_1', argsChars: 40, startedAtMs: t0 + 1000, completedAtMs: t0 + 1500 }),
        msg({ hasThinking: true, thinkingChars: 100, startedAtMs: t0 + 2000 }),
        msg({ hasText: true, textChars: 400, startedAtMs: t0 + 2500 }),
        msg({ isUser: true, textChars: 40, modelName: 'grok-4.7', contextTokensAtCreation: 60_000, startedAtMs: t0 + 10_000 }),
        msg({ hasText: true, textChars: 400, startedAtMs: t0 + 11_000 }),
      ],
      { modelName: 'grok-4.7', modelParams: { fast: 'true', context: '256k' } },
    ),
  );
  const turn = e.turns[0];
  assert.equal(turn.fast, true);
  assert.equal(turn.priceKey, 'grok-4-7');
  assert.ok(turn.compacted);
  assert.ok(turn.endContext < 70_000, 'the recorded drop in context is kept');
  assert.equal(turn.calls[0].contextTokens, 256_000);
  assert.ok(turn.calls[1].contextTokens < 70_000);
  assert.ok(turn.rawCostUsd < 3, `priced near the 256k window, got ${turn.rawCostUsd}`);
});

test('included models count toward the pool, and calibration factors apply per model', () => {
  const messages = [
    msg({ isUser: true, modelName: 'grok-4.7', contextTokensAtCreation: 30_000 }),
    msg({ hasText: true, textChars: 400 }),
  ];
  const plain = estimateChat(record(messages, { modelName: 'grok-4.7', contextTokensUsed: 31_000 }));
  const scaled = estimateChat(record(messages, { modelName: 'grok-4.7', contextTokensUsed: 31_000 }), {
    ...DEFAULT_OPTIONS,
    factors: { 'grok-4-7': 2 },
  });
  assert.equal(plain.billedUsd, 0);
  assert.ok(plain.includedUsd > 0);
  assert.ok(Math.abs(scaled.includedUsd - 2 * plain.includedUsd) < 1e-12);
});

test('turns shared with the chat a fork came from are not counted again', () => {
  const shared = msg({ isUser: true, modelName: 'claude-opus-5-5', contextTokensAtCreation: 10_000 });
  const own = msg({ isUser: true, modelName: 'claude-opus-5-5', contextTokensAtCreation: 20_000 });
  const e = estimateChat(
    record([shared, msg({ hasText: true, textChars: 400 }), own, msg({ hasText: true, textChars: 400 })], {
      contextTokensUsed: 21_000,
    }),
    DEFAULT_OPTIONS,
    [],
    new Set([shared.bubbleId]),
  );
  assert.equal(e.turns[0].inherited, true);
  assert.equal(e.turns[1].inherited, false);
  assert.ok(Math.abs(e.billedUsd - e.turns[1].costUsd) < 1e-12);
  assert.ok(Math.abs(e.inheritedUsd - e.turns[0].costUsd) < 1e-12);
});

test('model ids carrying a -fast suffix use the fast price even when another model is configured', () => {
  const t0 = 1_000_000;
  const e = estimateChat(
    record(
      [
        msg({ isUser: true, modelName: 'grok-4.7-high-fast', contextTokensAtCreation: 50_000, startedAtMs: t0 }),
        msg({ hasText: true, textChars: 400, startedAtMs: t0 + 1000 }),
      ],
      { modelName: 'gemini-4-neon', contextTokensUsed: 50_200 },
    ),
  );
  assert.equal(e.turns[0].fast, true);
  assert.equal(e.turns[0].priceKey, 'grok-4-7');
  // 50,000 fresh * $4/M + 120 out * $12/M ≈ $0.20144 (twice the non-fast $2/M rate)
  assert.ok(e.turns[0].rawCostUsd > 0.18, `expected fast rate > $0.18, got ${e.turns[0].rawCostUsd}`);
});

test('price lookup normalizes ids and prefers the longest match', () => {
  assert.equal(lookupPrice('claude-opus-5-5-thinking-high').key, 'claude-opus-5-5');
  assert.equal(lookupPrice('Claude Opus 5.5').key, 'claude-opus-5-5');
  assert.equal(lookupPrice('composer-2.5-fast').key, 'composer-2-5-fast');
  assert.equal(lookupPrice('grok-4.7').price.included, true);
  assert.equal(lookupPrice('grok-4.7-fast').price.output, 12);
  assert.equal(lookupPrice('grok-4.5-fast').price.output, 18, 'fast is its own price, not double the base');
  assert.equal(lookupPrice('grok-4.7-500k-fast').price.input, 6);
  assert.equal(lookupPrice('mystery-model').known, false);
  assert.equal(lookupPrice('mystery-model', { 'mystery-model': { output: 1 } }).known, true);
});
