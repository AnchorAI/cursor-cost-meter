import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Db, defaultDatabasePath, openDb } from './db';
import { ChatRecord, ChatSummary, Message } from './store';

interface ProtoField {
  field: number;
  wire: number;
  varint?: number;
  buf?: Buffer;
}

interface RootJson {
  promptPrefix?: string[];
  summarySlot?: string[];
  body?: [number, number];
  lastTurn?: string;
  turns?: [number, number];
  archives?: [number, number];
}

interface ParsedRoot {
  json: RootJson;
  contextTokensUsed?: number;
  contextTokenLimit?: number;
  fixedOverheadTokens?: number;
  convChars?: number;
  convTokens?: number;
  subagentIds: string[];
  subagentModels: Map<string, string>;
  userBubbleIds: string[];
}

interface SessionMeta {
  sessionId?: string;
  title?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  isArchived?: boolean;
  workspacePaths?: string[];
  latestRootBlobIdHex?: string;
}

export interface RequestedModel {
  modelName?: string;
  params: Record<string, string>;
}

export interface DaemonIndex {
  subagentIds: Set<string>;
  childrenByParent: Map<string, string[]>;
  requestedModels: Map<string, RequestedModel>;
}

const NON_FIXED_CATEGORY = /conversation|summar/i;
const DEFAULT_FIXED_OVERHEAD_TOKENS = 12_000;
const DEFAULT_SUMMARY_TOKENS = 3_000;
const DEFAULT_PROMPT_CPT = 3.2;
const BLOB_BATCH_SIZE = 400;

function readVarint(buf: Buffer, offset: number): { val: bigint; next: number } | undefined {
  let val = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.length && shift < 64n) {
    const b = buf[i++];
    val |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) return { val, next: i };
    shift += 7n;
  }
  return undefined;
}

export function parseProto(buf: Buffer): ProtoField[] | undefined {
  const fields: ProtoField[] = [];
  let i = 0;
  while (i < buf.length) {
    const tag = readVarint(buf, i);
    if (!tag) return undefined;
    i = tag.next;
    const field = Number(tag.val >> 3n);
    const wire = Number(tag.val & 7n);
    if (field <= 0) return undefined;
    if (wire === 0) {
      const v = readVarint(buf, i);
      if (!v) return undefined;
      i = v.next;
      fields.push({ field, wire, varint: v.val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v.val) : undefined });
    } else if (wire === 1) {
      if (i + 8 > buf.length) return undefined;
      fields.push({ field, wire, buf: buf.subarray(i, i + 8) });
      i += 8;
    } else if (wire === 2) {
      const len = readVarint(buf, i);
      if (!len) return undefined;
      const n = Number(len.val);
      i = len.next;
      if (n < 0 || i + n > buf.length) return undefined;
      fields.push({ field, wire, buf: buf.subarray(i, i + n) });
      i += n;
    } else if (wire === 5) {
      if (i + 4 > buf.length) return undefined;
      fields.push({ field, wire, buf: buf.subarray(i, i + 4) });
      i += 4;
    } else {
      return undefined;
    }
  }
  return fields;
}

function protoVarint(fields: ProtoField[] | undefined, field: number): number | undefined {
  return fields?.find((f) => f.field === field && f.wire === 0)?.varint;
}

function protoBuf(fields: ProtoField[] | undefined, field: number): Buffer | undefined {
  return fields?.find((f) => f.field === field && f.wire === 2)?.buf;
}

function protoBufs(fields: ProtoField[] | undefined, field: number): Buffer[] {
  return fields?.filter((f) => f.field === field && f.wire === 2 && f.buf !== undefined).map((f) => f.buf!) ?? [];
}

function protoStr(fields: ProtoField[] | undefined, field: number): string | undefined {
  const b = protoBuf(fields, field);
  if (!b || !b.length) return undefined;
  return b.toString('utf8');
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function readJsonFile<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function hasSessionsDir(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, 'sessions')).isDirectory();
  } catch {
    return false;
  }
}

// Discovers the agent-host-daemon directory from Cursor's import ledger next to state.vscdb,
// falling back to standard locations when reading the default Cursor database.
export function findAgentHostDir(dbFilePath?: string): string | undefined {
  if (dbFilePath) {
    const ledger = readJsonFile<{ targets?: Record<string, unknown> }>(
      path.join(path.dirname(dbFilePath), 'agent-host-import-ledger.json'),
    );
    if (ledger?.targets) {
      for (const key of Object.keys(ledger.targets)) {
        const nul = key.indexOf('\0');
        const sockPath = nul >= 0 ? key.slice(nul + 1) : key;
        if (sockPath) {
          const dir = path.dirname(sockPath);
          if (hasSessionsDir(dir)) return dir;
        }
      }
    }
    if (path.resolve(dbFilePath) !== path.resolve(defaultDatabasePath())) return undefined;
  }
  const home = os.homedir();
  for (const dir of [path.join(home, '.grok', 'agent-host-daemon'), path.join(home, '.cursor', 'agent-host-daemon')]) {
    if (hasSessionsDir(dir)) return dir;
  }
  return undefined;
}

function parseRequestedModel(buf: Buffer): RequestedModel | undefined {
  const fields = parseProto(buf);
  if (!fields) return undefined;
  const modelName = protoStr(fields, 1);
  const params: Record<string, string> = {};
  for (const entry of protoBufs(fields, 3)) {
    const ef = parseProto(entry);
    const k = protoStr(ef, 1);
    const v = protoStr(ef, 2);
    if (k && v !== undefined) params[k] = v;
  }
  return modelName || Object.keys(params).length ? { modelName, params } : undefined;
}

let cachedDaemonIndex: { key: string; value: DaemonIndex } | undefined;

export function loadDaemonIndex(agentHostDir: string): DaemonIndex {
  const dataFile = path.join(agentHostDir, 'data.sqlite');
  if (!fs.existsSync(dataFile)) {
    return { subagentIds: new Set(), childrenByParent: new Map(), requestedModels: new Map() };
  }
  let cacheKey = '';
  try {
    const main = fs.statSync(dataFile);
    let walKey = '0:0';
    try {
      const wal = fs.statSync(`${dataFile}-wal`);
      walKey = `${wal.mtimeMs}:${wal.size}`;
    } catch {
      // no WAL file
    }
    cacheKey = `${dataFile}:${main.mtimeMs}:${main.size}:${walKey}`;
    if (cachedDaemonIndex?.key === cacheKey) return cachedDaemonIndex.value;
  } catch {
    // proceed without cache
  }

  const subagentIds = new Set<string>();
  const childrenByParent = new Map<string, string[]>();
  const requestedModels = new Map<string, RequestedModel>();

  let db: Db | undefined;
  try {
    db = openDb(dataFile);
    const subRows = db.all(
      `select key, cast(value as text) v from ItemTable where key >= 'agentHostDaemon:subagentChild:' and key < 'agentHostDaemon:subagentChild;'`,
    );
    const prefix = 'agentHostDaemon:subagentChild:';
    for (const r of subRows) {
      const key = String(r.key ?? '');
      const rest = key.slice(prefix.length);
      const colon = rest.indexOf(':');
      if (colon <= 0) continue;
      const parentId = rest.slice(0, colon);
      let childId: string | undefined;
      try {
        childId = str(JSON.parse(String(r.v ?? '')));
      } catch {
        childId = str(r.v);
      }
      if (!childId) continue;
      subagentIds.add(childId);
      const list = childrenByParent.get(parentId) ?? [];
      if (!list.includes(childId)) list.push(childId);
      childrenByParent.set(parentId, list);
    }

    const modelPrefix = 'agentHostDaemon:requestedModel:';
    const modelRows = db.all(
      `select key, hex(value) h from cursorDiskKV where key >= 'agentHostDaemon:requestedModel:' and key < 'agentHostDaemon:requestedModel;'`,
    );
    for (const r of modelRows) {
      const sessionId = String(r.key ?? '').slice(modelPrefix.length);
      const hex = str(r.h);
      if (!sessionId || !hex) continue;
      const parsed = parseRequestedModel(Buffer.from(hex, 'hex'));
      if (parsed) requestedModels.set(sessionId, parsed);
    }
  } catch {
    // Missing or unreadable daemon index is non-fatal; session.sqlite files still load.
  } finally {
    db?.close();
  }
  const value: DaemonIndex = { subagentIds, childrenByParent, requestedModels };
  if (cacheKey) cachedDaemonIndex = { key: cacheKey, value };
  return value;
}

function readMeta(agentHostDir: string, id: string): SessionMeta | undefined {
  return readJsonFile<SessionMeta>(path.join(agentHostDir, 'sessions', id, 'meta.json'));
}

function sessionSqlitePath(agentHostDir: string, id: string): string {
  return path.join(agentHostDir, 'sessions', id, 'session.sqlite');
}

export function hasAgentHostSession(agentHostDir: string, id: string): boolean {
  return fs.existsSync(sessionSqlitePath(agentHostDir, id));
}

function metaToSummary(id: string, meta: SessionMeta, isSubagent: boolean): ChatSummary {
  const createdAt = num(meta.createdAtMs) ?? 0;
  const lastUpdatedAt = num(meta.updatedAtMs) ?? createdAt;
  const workspacePath = Array.isArray(meta.workspacePaths) ? str(meta.workspacePaths[0]) : undefined;
  return {
    id,
    name: str(meta.title) ?? 'Untitled chat',
    createdAt,
    lastUpdatedAt,
    isArchived: meta.isArchived === true,
    isSubagent,
    workspacePath,
    wasMoved: false,
  };
}

export function listAgentHostChats(
  agentHostDir: string,
  opts: { since?: number },
  index = loadDaemonIndex(agentHostDir),
): ChatSummary[] {
  const sessionsDir = path.join(agentHostDir, 'sessions');
  let entries: string[];
  try {
    entries = fs.readdirSync(sessionsDir);
  } catch {
    return [];
  }
  const since = opts.since ?? 0;
  const out: ChatSummary[] = [];
  for (const id of entries) {
    if (index.subagentIds.has(id)) continue;
    const meta = readMeta(agentHostDir, id);
    if (!meta) continue;
    const updated = num(meta.updatedAtMs) ?? num(meta.createdAtMs) ?? 0;
    if (updated < since) continue;
    if (!hasAgentHostSession(agentHostDir, id)) continue;
    out.push(metaToSummary(id, meta, false));
  }
  return out;
}

export function getAgentHostChatSummary(
  agentHostDir: string,
  id: string,
  index = loadDaemonIndex(agentHostDir),
): ChatSummary | undefined {
  const meta = readMeta(agentHostDir, id);
  if (!meta || !hasAgentHostSession(agentHostDir, id)) return undefined;
  return metaToSummary(id, meta, index.subagentIds.has(id));
}

export function agentHostChangeStamp(agentHostDir: string, id: string): string | undefined {
  const meta = readMeta(agentHostDir, id);
  if (!meta) return undefined;
  let walSize = 0;
  try {
    walSize = fs.statSync(`${sessionSqlitePath(agentHostDir, id)}-wal`).size;
  } catch {
    walSize = 0;
  }
  return `${num(meta.updatedAtMs) ?? 0}:${str(meta.latestRootBlobIdHex) ?? ''}:${walSize}`;
}

export function parseRootBlob(buf: Buffer): ParsedRoot | undefined {
  const idxBrace = buf.indexOf(0x7b);
  if (idxBrace < 0) return undefined;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let jsonEnd = -1;
  for (let i = idxBrace; i < buf.length; i++) {
    const c = buf[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === 92) esc = true;
      else if (c === 34) inStr = false;
    } else {
      if (c === 34) inStr = true;
      else if (c === 123) depth++;
      else if (c === 125) {
        depth--;
        if (depth === 0) {
          jsonEnd = i + 1;
          break;
        }
      }
    }
  }
  if (jsonEnd < 0) return undefined;

  let json: RootJson;
  try {
    json = JSON.parse(buf.subarray(idxBrace, jsonEnd).toString('utf8')) as RootJson;
  } catch {
    return undefined;
  }

  const tail = parseProto(buf.subarray(jsonEnd));
  let contextTokensUsed: number | undefined;
  let contextTokenLimit: number | undefined;
  let fixedOverheadTokens: number | undefined;
  let convChars: number | undefined;
  let convTokens: number | undefined;

  const f5 = protoBuf(tail, 5);
  if (f5) {
    const f5m = parseProto(f5);
    contextTokensUsed = protoVarint(f5m, 1);
    contextTokenLimit = protoVarint(f5m, 2);
    const f5Breakdown = protoBuf(f5m, 3);
    if (f5Breakdown) {
      let fixed = 0;
      for (const catBuf of protoBufs(parseProto(f5Breakdown), 3)) {
        const cm = parseProto(catBuf);
        const id = protoStr(cm, 1) ?? '';
        const estTokens = protoVarint(cm, 3) ?? 0;
        const chars = protoVarint(cm, 4) ?? 0;
        if (!NON_FIXED_CATEGORY.test(id)) fixed += estTokens;
        if (id === 'conversation') {
          convChars = chars;
          convTokens = estTokens;
        }
      }
      if (fixed > 0) fixedOverheadTokens = fixed;
    }
  }

  const subagentSet = new Set<string>();
  const subagentModels = new Map<string, string>();
  for (const b of protoBufs(tail, 16)) {
    const m = parseProto(b);
    const childId = protoStr(m, 1);
    if (!childId) continue;
    subagentSet.add(childId);
    const info = parseProto(protoBuf(m, 2) ?? Buffer.alloc(0));
    const model = protoStr(info, 5);
    if (model) subagentModels.set(childId, model);
  }
  for (const b of protoBufs(tail, 31)) {
    const childId = protoStr(parseProto(b), 1);
    if (childId) subagentSet.add(childId);
  }

  const userBubbleIds = protoBufs(tail, 38)
    .map((b) => b.toString('utf8'))
    .filter(Boolean);

  return {
    json,
    contextTokensUsed,
    contextTokenLimit,
    fixedOverheadTokens,
    convChars,
    convTokens,
    subagentIds: [...subagentSet],
    subagentModels,
    userBubbleIds,
  };
}

function loadBlobs(sdb: Db, hashes: Iterable<string>): Map<string, Buffer> {
  const unique = [...new Set([...hashes].map((h) => h.toLowerCase()).filter(Boolean))];
  const out = new Map<string, Buffer>();
  for (let i = 0; i < unique.length; i += BLOB_BATCH_SIZE) {
    const chunk = unique.slice(i, i + BLOB_BATCH_SIZE);
    const keys = chunk.map((h) => `agentKv:blob:${h}`);
    const placeholders = keys.map(() => '?').join(',');
    const rows = sdb.all(`select key, hex(value) h from cursorDiskKV where key in (${placeholders})`, ...keys);
    for (const r of rows) {
      const hash = String(r.key ?? '').slice('agentKv:blob:'.length).toLowerCase();
      const hex = str(r.h);
      if (hash && hex) out.set(hash, Buffer.from(hex, 'hex'));
    }
  }
  return out;
}

function readLatestRootHash(sdb: Db, meta?: SessionMeta): string | undefined {
  const rows = sdb.all(`select cast(value as text) v from ItemTable where key = 'agentHost:sessionManifest'`);
  if (rows[0]?.v) {
    try {
      const manifest = JSON.parse(String(rows[0].v)) as { latestRootBlobIdHex?: string };
      if (str(manifest.latestRootBlobIdHex)) return manifest.latestRootBlobIdHex!.toLowerCase();
    } catch {
      // fall back to meta.json
    }
  }
  return str(meta?.latestRootBlobIdHex)?.toLowerCase();
}

function turnKey(index: number): string {
  return `agentHost:turns:${String(index).padStart(12, '0')}`;
}

function loadParsedRoot(agentHostDir: string, id: string): { sdb: Db; root: ParsedRoot } | undefined {
  const file = sessionSqlitePath(agentHostDir, id);
  if (!fs.existsSync(file)) return undefined;
  const meta = readMeta(agentHostDir, id);
  let sdb: Db | undefined;
  try {
    sdb = openDb(file);
    const rootHash = readLatestRootHash(sdb, meta);
    if (!rootHash) {
      sdb.close();
      return undefined;
    }
    const blob = loadBlobs(sdb, [rootHash]).get(rootHash);
    const root = blob ? parseRootBlob(blob) : undefined;
    if (!root) {
      sdb.close();
      return undefined;
    }
    return { sdb, root };
  } catch {
    sdb?.close();
    return undefined;
  }
}

export function agentHostFirstBubbleId(agentHostDir: string, id: string): string | undefined {
  const opened = loadParsedRoot(agentHostDir, id);
  if (!opened) return undefined;
  const { sdb, root } = opened;
  try {
    if (root.userBubbleIds.length) return root.userBubbleIds[0];
    let firstTurnHash: string | undefined;
    if (root.json.turns && root.json.turns[1] > root.json.turns[0]) {
      const rows = sdb.all(`select hex(value) h from cursorDiskKV where key = ?`, turnKey(root.json.turns[0]));
      firstTurnHash = str(rows[0]?.h)?.toLowerCase();
    } else if (str(root.json.lastTurn)) {
      firstTurnHash = root.json.lastTurn!.toLowerCase();
    }
    if (!firstTurnHash) return undefined;
    const tb = loadBlobs(sdb, [firstTurnHash]).get(firstTurnHash);
    const outer = tb ? parseProto(tb) : undefined;
    const inner = parseProto(protoBuf(outer, 1) ?? Buffer.alloc(0));
    const bid = protoStr(inner, 10);
    if (bid) return bid;
    const userHash = protoBuf(inner, 1)?.toString('hex');
    if (!userHash) return undefined;
    const ub = loadBlobs(sdb, [userHash]).get(userHash);
    return protoStr(ub ? parseProto(ub) : undefined, 2);
  } catch {
    return undefined;
  } finally {
    sdb.close();
  }
}

export function agentHostSharedHistory(
  agentHostDir: string,
  id: string,
  index = loadDaemonIndex(agentHostDir),
): { userBubbleIds: string[]; subagentIds: string[] } | undefined {
  const opened = loadParsedRoot(agentHostDir, id);
  if (!opened) return undefined;
  const { sdb, root } = opened;
  try {
    const subagentIds = new Set<string>([...root.subagentIds, ...(index.childrenByParent.get(id) ?? [])]);
    return {
      userBubbleIds: root.userBubbleIds,
      subagentIds: [...subagentIds],
    };
  } finally {
    sdb.close();
  }
}

function promptMessageChars(j: any): number {
  if (!j) return 0;
  if (typeof j.content === 'string') return j.content.length;
  if (!Array.isArray(j.content)) return 0;
  let total = 0;
  for (const c of j.content) {
    if (!c) continue;
    if (c.type === 'text' || c.type === 'reasoning') total += typeof c.text === 'string' ? c.text.length : 0;
    else if (c.type === 'tool-call') {
      total += (typeof c.toolName === 'string' ? c.toolName.length : 0) + JSON.stringify(c.args ?? '').length;
    } else if (c.type === 'tool-result') {
      total += typeof c.result === 'string' ? c.result.length : JSON.stringify(c.result ?? '').length;
    }
  }
  return total;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

interface ParsedTurnRaw {
  requestId?: string;
  bubbleId?: string;
  userHash?: string;
  stepHashes: string[];
  turnStartMs?: number;
  turnEndMs?: number;
}

function parseTurnBlob(buf: Buffer): ParsedTurnRaw | undefined {
  const outer = parseProto(buf);
  const innerBuf = protoBuf(outer, 1);
  if (!innerBuf) return undefined;
  const inner = parseProto(innerBuf);
  if (!inner) return undefined;
  const userHashBuf = protoBuf(inner, 1);
  const stepHashes = protoBufs(inner, 2)
    .filter((b) => b.length === 32)
    .map((b) => b.toString('hex'));
  const timing = parseProto(protoBuf(inner, 17) ?? Buffer.alloc(0));
  return {
    requestId: protoStr(inner, 3),
    bubbleId: protoStr(inner, 10),
    userHash: userHashBuf && userHashBuf.length === 32 ? userHashBuf.toString('hex') : undefined,
    stepHashes,
    turnStartMs: protoVarint(timing, 3),
    turnEndMs: protoVarint(timing, 4),
  };
}

function parseStepBlob(
  buf: Buffer,
  fallbackId: string,
  toolArgsChars: Map<string, number>,
): Message | undefined {
  const outer = parseProto(buf);
  if (!outer?.length || outer[0].wire !== 2 || !outer[0].buf) return undefined;
  const kind = outer[0].field;
  const fields = parseProto(outer[0].buf);
  if (!fields) return undefined;

  if (kind === 1) {
    // Assistant text reply
    const text = protoStr(fields, 1) ?? '';
    return {
      bubbleId: protoStr(fields, 4) ?? fallbackId,
      isUser: false,
      hasThinking: false,
      hasText: text.length > 0,
      isTool: false,
      hasRow: true,
      startedAtMs: protoVarint(fields, 2),
      completedAtMs: protoVarint(fields, 3),
      textChars: text.length,
      thinkingChars: 0,
      argsChars: 0,
    };
  }
  if (kind === 2) {
    // Tool call
    const toolCallId = protoStr(fields, 57);
    let argsChars = toolCallId ? toolArgsChars.get(toolCallId) : undefined;
    if (argsChars === undefined) {
      const payload = fields.find((f) => f.field < 50 && f.wire === 2 && f.buf);
      const argsBuf = payload?.buf ? protoBuf(parseProto(payload.buf), 1) : undefined;
      argsChars = argsBuf?.length ?? 0;
    }
    return {
      bubbleId: toolCallId ?? fallbackId,
      isUser: false,
      hasThinking: false,
      hasText: false,
      isTool: true,
      hasRow: true,
      startedAtMs: protoVarint(fields, 59),
      completedAtMs: protoVarint(fields, 60),
      toolCallId,
      textChars: 0,
      thinkingChars: 0,
      argsChars,
    };
  }
  if (kind === 3) {
    // Reasoning / thinking
    const text = protoStr(fields, 1) ?? '';
    return {
      bubbleId: fallbackId,
      isUser: false,
      hasThinking: true,
      hasText: false,
      isTool: false,
      hasRow: true,
      startedAtMs: protoVarint(fields, 3),
      completedAtMs: protoVarint(fields, 4),
      thinkingDurationMs: protoVarint(fields, 2),
      textChars: 0,
      thinkingChars: text.length,
      argsChars: 0,
    };
  }
  return undefined;
}

export function loadAgentHostChat(
  agentHostDir: string,
  summary: ChatSummary,
  fallbackVscdb?: ChatRecord,
  index = loadDaemonIndex(agentHostDir),
): ChatRecord | undefined {
  const opened = loadParsedRoot(agentHostDir, summary.id);
  if (!opened) return undefined;
  const { sdb, root } = opened;

  try {
    // 1. Collect active turn hashes from rootJson.turns [start, end) + rootJson.lastTurn.
    const turnHashes: string[] = [];
    if (root.json.turns && root.json.turns[1] > root.json.turns[0]) {
      const rows = sdb.all(
        `select key, hex(value) h from cursorDiskKV where key >= ? and key < ? order by key`,
        turnKey(root.json.turns[0]),
        turnKey(root.json.turns[1]),
      );
      for (const r of rows) {
        const h = str(r.h)?.toLowerCase();
        if (h) turnHashes.push(h);
      }
    }
    const lastTurn = str(root.json.lastTurn)?.toLowerCase();
    if (lastTurn && turnHashes[turnHashes.length - 1] !== lastTurn) turnHashes.push(lastTurn);

    // 2. Collect compaction archive prompt boundaries (uint32 LE at offset 38 of 42-byte archive record).
    const archiveEnds = new Set<number>();
    const archRows = sdb.all(
      `select hex(value) h from cursorDiskKV where key >= 'agentHost:archives:' and key < 'agentHost:archives;'`,
    );
    for (const r of archRows) {
      const hex = str(r.h);
      if (!hex) continue;
      const buf = Buffer.from(hex, 'hex');
      if (buf.length >= 42) archiveEnds.add(buf.readUInt32LE(38));
    }

    // 3. Collect prompt message hashes in index order.
    const promptRows = sdb.all(
      `select key, hex(value) h from cursorDiskKV where key >= 'agentHost:prompt:' and key < 'agentHost:prompt;' order by key`,
    );
    const promptHashes: { idx: number; hash: string }[] = [];
    for (const r of promptRows) {
      const idx = Number(String(r.key ?? '').slice('agentHost:prompt:'.length));
      const hash = str(r.h)?.toLowerCase();
      if (Number.isFinite(idx) && hash) promptHashes.push({ idx, hash });
    }

    // 4. First batch blob load: turns, prompts, promptPrefix, summarySlot.
    const prefixHashes = (root.json.promptPrefix ?? []).map((h) => h.toLowerCase());
    const summaryHashes = (root.json.summarySlot ?? []).map((h) => h.toLowerCase());
    const firstBatch = loadBlobs(sdb, [
      ...turnHashes,
      ...promptHashes.map((p) => p.hash),
      ...prefixHashes,
      ...summaryHashes,
    ]);

    // 5. Parse turn blobs and batch-load their user & step blobs.
    const parsedTurns: ParsedTurnRaw[] = [];
    const secondHashes: string[] = [];
    for (const h of turnHashes) {
      const tb = firstBatch.get(h);
      const parsed = tb ? parseTurnBlob(tb) : undefined;
      if (!parsed) continue;
      parsedTurns.push(parsed);
      if (parsed.userHash) secondHashes.push(parsed.userHash);
      for (const sh of parsed.stepHashes) secondHashes.push(sh);
    }
    const secondBatch = loadBlobs(sdb, secondHashes);

    // 6. Compute fixed overhead & effective chars-per-token from token breakdown / promptPrefix / body.
    const prefixBytes = prefixHashes.reduce((s, h) => s + (firstBatch.get(h)?.length ?? 0), 0);
    const summaryBytes = summaryHashes.reduce((s, h) => s + (firstBatch.get(h)?.length ?? 0), 0);
    const fixed =
      root.fixedOverheadTokens ??
      fallbackVscdb?.fixedOverheadTokens ??
      (prefixBytes > 0 ? Math.round(prefixBytes / 3.5) : DEFAULT_FIXED_OVERHEAD_TOKENS);
    const summaryTokens = summaryBytes > 0 ? Math.round(summaryBytes / 3.5) : DEFAULT_SUMMARY_TOKENS;

    // Parse prompt JSON entries once.
    const parsedPrompts: { idx: number; json: any; chars: number }[] = [];
    for (const p of promptHashes) {
      const b = firstBatch.get(p.hash);
      if (!b) continue;
      try {
        const json = JSON.parse(b.toString('utf8'));
        parsedPrompts.push({ idx: p.idx, json, chars: promptMessageChars(json) });
      } catch {
        // ignore non-JSON prompt entries
      }
    }

    let cpt = DEFAULT_PROMPT_CPT;
    if (root.convTokens && root.convTokens > 0 && root.convChars && root.convChars > 0) {
      cpt = clamp(root.convChars / root.convTokens, 2.0, 5.0);
    } else if (root.contextTokensUsed && root.contextTokensUsed > fixed && root.json.body) {
      const [bodyStart, bodyEnd] = root.json.body;
      let bodyChars = summaryBytes;
      for (const p of parsedPrompts) {
        if (p.idx >= bodyStart && p.idx < bodyEnd) bodyChars += p.chars;
      }
      if (bodyChars > 0) cpt = clamp(bodyChars / (root.contextTokensUsed - fixed), 2.0, 5.0);
    }

    // 7. Walk prompt entries to extract per-turn context size, model name, and tool args sizes.
    interface UserPromptInfo {
      reqId?: string;
      modelName?: string;
      contextTokens: number;
    }
    const userPrompts: UserPromptInfo[] = [];
    const userPromptByReqId = new Map<string, { idx: number; info: UserPromptInfo }>();
    const toolArgsChars = new Map<string, number>();
    const toolModelName = new Map<string, string>();

    let curTokens = fixed;
    let curUser: UserPromptInfo | undefined;
    for (const p of parsedPrompts) {
      if (archiveEnds.has(p.idx)) curTokens = fixed + summaryTokens;
      const j = p.json;
      if (j?.role === 'user') {
        const reqId = str(j.providerOptions?.cursor?.requestId);
        const info: UserPromptInfo = { reqId, contextTokens: Math.round(curTokens) };
        const pos = userPrompts.length;
        userPrompts.push(info);
        if (reqId && !userPromptByReqId.has(reqId)) userPromptByReqId.set(reqId, { idx: pos, info });
        curUser = info;
      } else if (j?.role === 'assistant' && Array.isArray(j.content)) {
        let modelName: string | undefined;
        for (const c of j.content) {
          const m = str(c?.providerOptions?.cursor?.modelName);
          if (m) modelName = m;
        }
        if (modelName && curUser && !curUser.modelName) curUser.modelName = modelName;
        for (const c of j.content) {
          if (c?.type === 'tool-call' && str(c.toolCallId)) {
            const tid = String(c.toolCallId);
            toolArgsChars.set(tid, JSON.stringify(c.args ?? '').length);
            if (modelName) toolModelName.set(tid, modelName);
          }
        }
      }
      curTokens += p.chars / cpt;
    }

    // 8. Index pre-migration state.vscdb user bubble metadata for migrated turns.
    const vscdbUserByBubble = new Map<string, Message>();
    if (fallbackVscdb) {
      for (const m of fallbackVscdb.messages) {
        if (m.isUser) vscdbUserByBubble.set(m.bubbleId, m);
      }
    }

    // 9. Assemble Message[] for all turns, matching each turn to its prompt entry.
    const messages: Message[] = [];
    let promptCursor = 0;
    const futureReqIds = new Set<string>(parsedTurns.map((t) => t.requestId).filter((r): r is string => Boolean(r)));
    let lastModelName: string | undefined;

    for (let ti = 0; ti < parsedTurns.length; ti++) {
      const t = parsedTurns[ti];
      const userBuf = t.userHash ? secondBatch.get(t.userHash) : undefined;
      const userFields = userBuf ? parseProto(userBuf) : undefined;
      const userText = protoStr(userFields, 1) ?? '';
      const bubbleId = t.bubbleId ?? protoStr(userFields, 2) ?? `turn-${ti}`;
      const userStartedAtMs = protoVarint(userFields, 25) ?? protoVarint(userFields, 26) ?? t.turnStartMs;

      let matchedPrompt: UserPromptInfo | undefined;
      if (t.requestId) {
        const hit = userPromptByReqId.get(t.requestId);
        if (hit) {
          matchedPrompt = hit.info;
          promptCursor = Math.max(promptCursor, hit.idx + 1);
        }
      }
      if (!matchedPrompt && promptCursor < userPrompts.length) {
        const cand = userPrompts[promptCursor];
        if (!cand.reqId || !futureReqIds.has(cand.reqId)) {
          matchedPrompt = cand;
          promptCursor++;
        }
      }

      const stepMessages: Message[] = [];
      let stepToolModel: string | undefined;
      for (let si = 0; si < t.stepHashes.length; si++) {
        const sb = secondBatch.get(t.stepHashes[si]);
        if (!sb) continue;
        const sm = parseStepBlob(sb, `${bubbleId}/s:${si}`, toolArgsChars);
        if (!sm) continue;
        if (sm.toolCallId && !stepToolModel) stepToolModel = toolModelName.get(sm.toolCallId);
        stepMessages.push(sm);
      }

      const vUser = vscdbUserByBubble.get(bubbleId);
      const modelName = matchedPrompt?.modelName ?? stepToolModel ?? vUser?.modelName;
      if (modelName) lastModelName = modelName;
      const contextTokensAtCreation = vUser?.contextTokensAtCreation ?? matchedPrompt?.contextTokens;

      messages.push({
        bubbleId,
        isUser: true,
        hasThinking: false,
        hasText: userText.length > 0,
        isTool: false,
        hasRow: true,
        startedAtMs: userStartedAtMs,
        textChars: userText.length,
        thinkingChars: 0,
        argsChars: 0,
        modelName,
        contextTokensAtCreation,
      });
      messages.push(...stepMessages);
    }

    const req = index.requestedModels.get(summary.id);
    const subagentIds = new Set<string>([
      ...root.subagentIds,
      ...(index.childrenByParent.get(summary.id) ?? []),
      ...(fallbackVscdb?.subagentIds ?? []),
    ]);

    return {
      summary,
      modelName: req?.modelName ?? fallbackVscdb?.modelName ?? lastModelName,
      modelParams: req?.params && Object.keys(req.params).length ? req.params : fallbackVscdb?.modelParams ?? {},
      maxMode: fallbackVscdb?.maxMode ?? false,
      contextTokensUsed: root.contextTokensUsed ?? fallbackVscdb?.contextTokensUsed,
      contextTokenLimit: root.contextTokenLimit ?? fallbackVscdb?.contextTokenLimit,
      fixedOverheadTokens: fixed,
      subagentIds: [...subagentIds],
      messages,
      predecessorIds: summary.predecessorIds ?? fallbackVscdb?.predecessorIds ?? [],
    };
  } catch {
    return fallbackVscdb;
  } finally {
    sdb.close();
  }
}
