import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { openDb } from '../src/db';
import { DEFAULT_OPTIONS } from '../src/estimate';
import { Meter } from '../src/meter';
import { getChatSummary, listChats, loadChat } from '../src/store';

function encodeVarint(value: number | bigint): Buffer {
  let v = BigInt(value);
  const bytes: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

function pbVarint(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function pbBytes(field: number, data: Buffer | string): Buffer {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf]);
}

function sha256(buf: Buffer): Buffer {
  return crypto.createHash('sha256').update(buf).digest();
}

function createSqlite(file: string, setup: (db: any) => void): void {
  const sqlite = require('node:sqlite');
  const db = new sqlite.DatabaseSync(file);
  try {
    setup(db);
  } finally {
    db.close();
  }
}

function setupTables(db: any): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)`);
  db.exec(`CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)`);
}

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-cost-meter-ah-'));
  const globalStorage = path.join(tmp, 'globalStorage');
  const daemonDir = path.join(tmp, 'agent-host-daemon');
  fs.mkdirSync(globalStorage, { recursive: true });
  fs.mkdirSync(path.join(daemonDir, 'sessions'), { recursive: true });

  const vscdbPath = path.join(globalStorage, 'state.vscdb');
  const sockPath = path.join(daemonDir, 'daemon.sock');
  fs.writeFileSync(
    path.join(globalStorage, 'agent-host-import-ledger.json'),
    JSON.stringify({ targets: { [`molten-local\u0000${sockPath}`]: {} } }),
  );

  // Build state.vscdb with only Turn 1 of the migrated chat ("Proposal shell rewrite analysis").
  const migratedId = '11111111-1111-1111-1111-111111111111';
  const nativeId = '22222222-2222-2222-2222-222222222222';
  const subagentId = '33333333-3333-3333-3333-333333333333';
  const t0 = 1_798_500_000_000;

  createSqlite(vscdbPath, (db) => {
    setupTables(db);
    db.exec(
      `CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER, subagentTypeName TEXT, value TEXT)`,
    );
    db.prepare(
      `INSERT INTO composerHeaders VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      migratedId,
      'ws1',
      t0,
      t0 + 1000,
      0,
      0,
      '',
      JSON.stringify({
        name: 'Proposal shell rewrite analysis',
        createdAt: t0,
        lastUpdatedAt: t0 + 1000,
        workspaceIdentifier: { id: 'ws1', uri: { fsPath: '/Users/test/repo' } },
      }),
    );
    db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(
      `composerData:${migratedId}`,
      JSON.stringify({
        modelConfig: { modelName: 'gemini-4-neon', selectedModels: [{ modelId: 'gemini-4-neon', parameters: [] }] },
        contextTokensUsed: 40_000,
        contextTokenLimit: 300_000,
        fullConversationHeadersOnly: [
          { bubbleId: 'u-1', type: 1, startedAtMs: t0 },
          { bubbleId: 'a-1', type: 2, startedAtMs: t0 + 500, grouping: { hasText: true } },
        ],
      }),
    );
    db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(
      `bubbleId:${migratedId}:u-1`,
      JSON.stringify({
        type: 1,
        text: 'analyze proposal shell',
        modelInfo: { modelName: 'gemini-4-neon' },
        contextWindowStatusAtCreation: { tokensUsed: 20_000 },
        startedAtMs: t0,
      }),
    );
    db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(
      `bubbleId:${migratedId}:a-1`,
      JSON.stringify({ type: 2, text: 'first reply', startedAtMs: t0 + 500 }),
    );
  });

  // Build data.sqlite with requestedModel + subagentChild mapping.
  createSqlite(path.join(daemonDir, 'data.sqlite'), (db) => {
    setupTables(db);
    db.prepare(`INSERT INTO ItemTable VALUES (?, ?)`).run(
      `agentHostDaemon:subagentChild:${nativeId}:0_tool_sub1`,
      JSON.stringify(subagentId),
    );
    const reqModel = Buffer.concat([
      pbBytes(1, 'gemini-4-neon'),
      pbBytes(3, Buffer.concat([pbBytes(1, 'context'), pbBytes(2, '300k')])),
    ]);
    db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(`agentHostDaemon:requestedModel:${migratedId}`, reqModel);
    db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(`agentHostDaemon:requestedModel:${nativeId}`, reqModel);
    db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(
      `agentHostDaemon:requestedModel:${subagentId}`,
      pbBytes(1, 'gemini-4-neon-medium'),
    );
  });

  // Helper to build a session.sqlite
  function writeSession(
    id: string,
    opts: {
      title?: string;
      createdAt: number;
      updatedAt: number;
      turnsStartOffset?: number;
      turns: {
        reqId: string;
        bubbleId: string;
        userText: string;
        startMs: number;
        endMs: number;
        steps: Buffer[];
      }[];
      prompts: any[];
      archiveEndIndices?: number[];
      ctxUsed: number;
      ctxLimit: number;
      fixedTokens: number;
    },
  ): string {
    const sdir = path.join(daemonDir, 'sessions', id);
    fs.mkdirSync(sdir, { recursive: true });
    let rootHashHex = '';
    createSqlite(path.join(sdir, 'session.sqlite'), (db) => {
      setupTables(db);
      const putBlob = (buf: Buffer): Buffer => {
        const hash = sha256(buf);
        db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(`agentKv:blob:${hash.toString('hex')}`, buf);
        return hash;
      };

      const turnHashes: Buffer[] = [];
      for (const t of opts.turns) {
        const userBlob = Buffer.concat([
          pbBytes(1, t.userText),
          pbBytes(2, t.bubbleId),
          pbVarint(25, t.startMs),
        ]);
        const userHash = putBlob(userBlob);
        const stepHashes = t.steps.map(putBlob);
        const turnInner = Buffer.concat([
          pbBytes(1, userHash),
          ...stepHashes.map((h) => pbBytes(2, h)),
          pbBytes(3, t.reqId),
          pbBytes(10, t.bubbleId),
          pbBytes(17, Buffer.concat([pbBytes(1, t.reqId), pbVarint(3, t.startMs), pbVarint(4, t.endMs)])),
        ]);
        const turnBlob = pbBytes(1, turnInner);
        turnHashes.push(putBlob(turnBlob));
      }

      const startIdx = opts.turnsStartOffset ?? 0;
      // Write dummy stale turns before startIdx to verify rootJson.turns slice is respected.
      for (let i = 0; i < startIdx; i++) {
        const key = `agentHost:turns:${String(i).padStart(12, '0')}`;
        db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(key, turnHashes[0]);
      }
      const listTurns = turnHashes.slice(0, -1);
      for (let i = 0; i < listTurns.length; i++) {
        const key = `agentHost:turns:${String(startIdx + i).padStart(12, '0')}`;
        db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(key, listTurns[i]);
      }
      const lastTurnHex = turnHashes[turnHashes.length - 1].toString('hex');

      for (let i = 0; i < opts.prompts.length; i++) {
        const hash = putBlob(Buffer.from(JSON.stringify(opts.prompts[i]), 'utf8'));
        const key = `agentHost:prompt:${String(i).padStart(12, '0')}`;
        db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(key, hash);
      }

      for (let i = 0; i < (opts.archiveEndIndices ?? []).length; i++) {
        const endIdx = opts.archiveEndIndices![i];
        const arch = Buffer.alloc(42);
        arch.writeUInt32LE(endIdx, 38);
        db.prepare(`INSERT INTO cursorDiskKV VALUES (?, ?)`).run(`agentHost:archives:${String(i).padStart(12, '0')}`, arch);
      }

      const rootJson = {
        version: 1,
        promptPrefix: [],
        summarySlot: [],
        body: [opts.archiveEndIndices?.slice(-1)[0] ?? 0, opts.prompts.length],
        lastTurn: lastTurnHex,
        turns: [startIdx, startIdx + listTurns.length],
        archives: [0, (opts.archiveEndIndices ?? []).length],
      };
      const catFixed = Buffer.concat([pbBytes(1, 'system_prompt'), pbVarint(3, opts.fixedTokens), pbVarint(4, opts.fixedTokens * 4)]);
      const catConv = Buffer.concat([pbBytes(1, 'conversation'), pbVarint(3, Math.max(1, opts.ctxUsed - opts.fixedTokens)), pbVarint(4, Math.max(1, opts.ctxUsed - opts.fixedTokens) * 3)]);
      const f5Breakdown = Buffer.concat([pbVarint(1, opts.ctxUsed), pbVarint(2, opts.ctxLimit), pbBytes(3, catFixed), pbBytes(3, catConv)]);
      const f5 = Buffer.concat([pbVarint(1, opts.ctxUsed), pbVarint(2, opts.ctxLimit), pbBytes(3, f5Breakdown)]);
      const tail = Buffer.concat([
        pbBytes(5, f5),
        ...opts.turns.map((t) => pbBytes(38, t.bubbleId)),
      ]);
      const rootBlob = Buffer.concat([Buffer.from([0x0a, 0x02, 0x00, 0x00]), Buffer.from(JSON.stringify(rootJson), 'utf8'), tail]);
      rootHashHex = putBlob(rootBlob).toString('hex');

      db.prepare(`INSERT INTO ItemTable VALUES (?, ?)`).run(
        'agentHost:sessionManifest',
        JSON.stringify({ manifestVersion: 2, sessionId: id, latestRootBlobIdHex: rootHashHex }),
      );
    });
    fs.writeFileSync(
      path.join(sdir, 'meta.json'),
      JSON.stringify({
        schemaVersion: 1,
        sessionId: id,
        title: opts.title,
        createdAtMs: opts.createdAt,
        updatedAtMs: opts.updatedAt,
        isArchived: false,
        workspacePaths: ['/Users/test/repo'],
        latestRootBlobIdHex: rootHashHex,
      }),
    );
    return rootHashHex;
  }

  const thinkingStep = (text: string, ms: number, startMs: number) =>
    pbBytes(3, Buffer.concat([pbBytes(1, text), pbVarint(2, ms), pbVarint(3, startMs), pbVarint(4, startMs + ms)]));
  const toolStep = (toolCallId: string, startMs: number, endMs: number) =>
    pbBytes(2, Buffer.concat([pbBytes(57, toolCallId), pbVarint(59, startMs), pbVarint(60, endMs)]));
  const textStep = (text: string, startMs: number, endMs: number) =>
    pbBytes(1, Buffer.concat([pbBytes(1, text), pbVarint(2, startMs), pbVarint(3, endMs)]));

  // Migrated chat: 3 turns (turn 1 migrated, turn 2 notification without reqId after compaction, turn 3 lastTurn)
  // with turnsStartOffset = 2 to verify stale indices [0, 1] are ignored!
  writeSession(migratedId, {
    title: 'Proposal shell rewrite analysis',
    createdAt: t0,
    updatedAt: t0 + 120_000,
    turnsStartOffset: 2,
    turns: [
      {
        reqId: 'req-1',
        bubbleId: 'u-1',
        userText: 'analyze proposal shell',
        startMs: t0,
        endMs: t0 + 5_000,
        steps: [
          thinkingStep('thinking 1', 1000, t0 + 500),
          toolStep('0_tool_abc', t0 + 1500, t0 + 2000),
          textStep('reply 1', t0 + 3000, t0 + 4000),
        ],
      },
      {
        reqId: 'req-2-notif',
        bubbleId: 'u-2',
        userText: '<system_notification>task finished</system_notification>',
        startMs: t0 + 60_000,
        endMs: t0 + 62_000,
        steps: [textStep('acknowledged', t0 + 61_000, t0 + 62_000)],
      },
      {
        reqId: 'req-3',
        bubbleId: 'u-3',
        userText: 'now implement it',
        startMs: t0 + 100_000,
        endMs: t0 + 120_000,
        steps: [thinkingStep('deep thought', 2000, t0 + 101_000), textStep('done!', t0 + 105_000, t0 + 110_000)],
      },
    ],
    prompts: [
      { role: 'user', content: [{ type: 'text', text: 'analyze proposal shell' }], providerOptions: { cursor: { requestId: 'req-1' } } },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking 1', providerOptions: { cursor: { modelName: 'gemini-4-neon-medium' } } },
          { type: 'tool-call', toolCallId: '0_tool_abc', toolName: 'Read', args: { path: 'a.py' } },
        ],
      },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: '0_tool_abc', result: 'x'.repeat(180_000) }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] },
      // Archive boundary at prompt index 4 compacts context!
      { role: 'user', content: [{ type: 'text', text: '<system_notification>task finished</system_notification>' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'acknowledged', providerOptions: { cursor: { modelName: 'gemini-4-neon-medium' } } }] },
      { role: 'user', content: [{ type: 'text', text: 'now implement it' }], providerOptions: { cursor: { requestId: 'req-3' } } },
      { role: 'assistant', content: [{ type: 'text', text: 'done!', providerOptions: { cursor: { modelName: 'gemini-4-neon-high' } } }] },
    ],
    archiveEndIndices: [4],
    ctxUsed: 30_000,
    ctxLimit: 300_000,
    fixedTokens: 18_000,
  });

  // Host-native chat (not in state.vscdb at all) with a linked subagent
  writeSession(nativeId, {
    title: 'Host native chat',
    createdAt: t0 + 200_000,
    updatedAt: t0 + 250_000,
    turns: [
      {
        reqId: 'req-n1',
        bubbleId: 'nu-1',
        userText: 'spawn subagent',
        startMs: t0 + 200_000,
        endMs: t0 + 250_000,
        steps: [toolStep('0_tool_sub1', t0 + 201_000, t0 + 240_000), textStep('finished', t0 + 245_000, t0 + 250_000)],
      },
    ],
    prompts: [
      { role: 'user', content: [{ type: 'text', text: 'spawn subagent' }], providerOptions: { cursor: { requestId: 'req-n1' } } },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: '0_tool_sub1', toolName: 'Task', args: { prompt: 'do work' }, providerOptions: { cursor: { modelName: 'grok-4.7-high-fast' } } },
        ],
      },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: '0_tool_sub1', result: 'ok' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'finished' }] },
    ],
    ctxUsed: 25_000,
    ctxLimit: 300_000,
    fixedTokens: 15_000,
  });

  // Subagent session (only lastTurn, turns: [0, 0])
  writeSession(subagentId, {
    title: 'Explore helper',
    createdAt: t0 + 202_000,
    updatedAt: t0 + 239_000,
    turns: [
      {
        reqId: 'req-s1',
        bubbleId: 'su-1',
        userText: 'do work',
        startMs: t0 + 202_000,
        endMs: t0 + 239_000,
        steps: [textStep('subagent result', t0 + 230_000, t0 + 239_000)],
      },
    ],
    prompts: [
      { role: 'user', content: [{ type: 'text', text: 'do work' }], providerOptions: { cursor: { requestId: 'req-s1' } } },
      { role: 'assistant', content: [{ type: 'text', text: 'subagent result', providerOptions: { cursor: { modelName: 'gemini-4-neon-medium' } } }] },
    ],
    ctxUsed: 12_000,
    ctxLimit: 300_000,
    fixedTokens: 9_000,
  });

  return { tmp, vscdbPath, daemonDir, migratedId, nativeId, subagentId };
}

test('reads post-migration turns, compaction, host-native chats, and subagents from agent-host-daemon', () => {
  const { tmp, vscdbPath, migratedId, nativeId, subagentId } = makeFixture();
  const db = openDb(vscdbPath);
  try {
    const chats = listChats(db, { limit: 10 });
    assert.deepEqual(
      chats.map((c) => c.id),
      [nativeId, migratedId],
      'lists host-native and migrated chats newest first, excluding subagents',
    );

    const migratedSummary = getChatSummary(db, migratedId)!;
    const migratedRec = loadChat(db, migratedSummary)!;
    assert.equal(migratedRec.fixedOverheadTokens, 18_000);
    assert.equal(migratedRec.contextTokensUsed, 30_000);

    const meter = new Meter(DEFAULT_OPTIONS);
    const migratedEst = meter.estimate(db, migratedSummary)!;
    assert.equal(migratedEst.turns.length, 3, 'reads all 3 active turns and ignores stale turns before rootJson.turns[0]');
    assert.equal(migratedEst.turns[0].calls.length, 2);
    assert.equal(migratedEst.turns[0].startContext, 20_006, 'keeps exact pre-migration state.vscdb context on Turn 1');
    assert.equal(migratedEst.turns[0].model, 'gemini-4-neon-medium');
    assert.equal(migratedEst.turns[1].model, 'gemini-4-neon-medium', 'matches system_notification turn without requestId');
    assert.ok(migratedEst.turns[1].startContext < 30_000, 'resets context after archive compaction boundary');
    assert.equal(migratedEst.turns[2].model, 'gemini-4-neon-high');
    assert.equal(migratedEst.turns[2].endContext, 30_000);

    const nativeSummary = getChatSummary(db, nativeId)!;
    const nativeEst = meter.estimate(db, nativeSummary)!;
    assert.equal(nativeEst.turns.length, 1);
    assert.equal(nativeEst.turns[0].model, 'grok-4.7-high-fast');
    assert.equal(nativeEst.turns[0].fast, true);
    assert.equal(nativeEst.turns[0].included, true);
    assert.equal(nativeEst.subagents.length, 1);
    assert.equal(nativeEst.subagents[0].chat.id, subagentId);
    assert.equal(nativeEst.subagents[0].chat.name, 'Explore helper');
    assert.equal(nativeEst.subagents[0].turns.length, 1);
    assert.ok(nativeEst.billedUsd > 0, 'includes billed subagent cost');
    assert.ok(nativeEst.includedUsd > 0, 'tracks host-native included-pool cost');
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
