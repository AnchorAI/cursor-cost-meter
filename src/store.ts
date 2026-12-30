import {
  agentHostChangeStamp,
  agentHostFirstBubbleId,
  agentHostSharedHistory,
  findAgentHostDir,
  getAgentHostChatSummary,
  hasAgentHostSession,
  listAgentHostChats,
  loadAgentHostChat,
  loadDaemonIndex,
} from './agentHost';
import { Db, Row } from './db';

export interface ChatSummary {
  id: string;
  name: string;
  createdAt: number;
  lastUpdatedAt: number;
  isArchived: boolean;
  isSubagent: boolean;
  subagentType?: string;
  workspaceId?: string;
  workspacePath?: string;
  wasMoved: boolean;
  // Archived records this chat was copied from, for example when it was moved to another workspace.
  predecessorIds?: string[];
  // Active older chats this one was forked from; their turns are shared history.
  inheritsFrom?: string[];
}

export interface Message {
  bubbleId: string;
  isUser: boolean;
  hasThinking: boolean;
  hasText: boolean;
  isTool: boolean;
  hasRow: boolean;
  startedAtMs?: number;
  completedAtMs?: number;
  thinkingDurationMs?: number;
  toolCallId?: string;
  textChars: number;
  thinkingChars: number;
  argsChars: number;
  modelName?: string;
  contextTokensAtCreation?: number;
}

export interface ChatRecord {
  summary: ChatSummary;
  modelName?: string;
  modelParams: Record<string, string>;
  maxMode: boolean;
  contextTokensUsed?: number;
  contextTokenLimit?: number;
  fixedOverheadTokens?: number;
  subagentIds: string[];
  messages: Message[];
  predecessorIds: string[];
}

const MOVE_MATCH_WINDOW_MS = 2 * 60 * 1000;

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function parseJson(v: unknown): any {
  if (typeof v !== 'string') {
    if (v instanceof Uint8Array) v = Buffer.from(v).toString('utf8');
    else return undefined;
  }
  try {
    return JSON.parse(v as string);
  } catch {
    return undefined;
  }
}

function isoToMs(v: unknown): number | undefined {
  if (typeof v !== 'string') return num(v);
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

function toSummary(r: Row): ChatSummary {
  const head = parseJson(r.value) ?? {};
  const history: any[] = Array.isArray(head.agentLocationHistory) ? head.agentLocationHistory : [];
  return {
    id: String(r.composerId),
    name: str(head.name) ?? 'Untitled chat',
    createdAt: num(r.createdAt) ?? num(head.createdAt) ?? 0,
    lastUpdatedAt: num(r.lastUpdatedAt) ?? num(head.lastUpdatedAt) ?? num(r.createdAt) ?? 0,
    isArchived: Boolean(num(r.isArchived)) || head.isArchived === true,
    isSubagent: Boolean(num(r.isSubagent)),
    subagentType: str(r.subagentTypeName),
    workspaceId: str(r.workspaceId) ?? str(head.workspaceIdentifier?.id),
    workspacePath: str(head.workspaceIdentifier?.uri?.fsPath),
    wasMoved: history.some((h) => h?.reason === 'moved'),
  };
}

const HEADER_COLUMNS = 'composerId, createdAt, lastUpdatedAt, isArchived, isSubagent, subagentTypeName, workspaceId, value';

function firstBubbleId(db: Db, chatId: string): string | undefined {
  const chunk = db.all(
    `select json_extract(cast(value as text), '$[0].bubbleId') id from cursorDiskKV where key = ?`,
    `composerConvHeaders:${chatId}:000000`,
  );
  if (str(chunk[0]?.id)) return str(chunk[0].id);
  const data = db.all(
    `select json_extract(cast(value as text), '$.fullConversationHeadersOnly[0].bubbleId') id from cursorDiskKV where key = ?`,
    `composerData:${chatId}`,
  );
  return str(data[0]?.id);
}

function mergeSummary(vscdb: ChatSummary | undefined, host: ChatSummary | undefined): ChatSummary | undefined {
  if (!vscdb) return host;
  if (!host) return vscdb;
  const hostHasName = host.name !== 'Untitled chat';
  return {
    id: host.id,
    name: hostHasName ? host.name : vscdb.name,
    createdAt: host.createdAt || vscdb.createdAt,
    lastUpdatedAt: Math.max(host.lastUpdatedAt, vscdb.lastUpdatedAt),
    isArchived: host.isArchived,
    isSubagent: host.isSubagent || vscdb.isSubagent,
    subagentType: host.subagentType ?? vscdb.subagentType,
    workspaceId: vscdb.workspaceId,
    workspacePath: host.workspacePath ?? vscdb.workspacePath,
    wasMoved: vscdb.wasMoved,
  };
}

// Copies of a conversation (moves between workspaces, forks) keep the original message ids,
// so chats that start with the same message share history.
export function listChats(db: Db, opts: { limit: number; since?: number }): ChatSummary[] {
  const rows = db.all(
    `select ${HEADER_COLUMNS} from composerHeaders
     where isSubagent = 0 and coalesce(lastUpdatedAt, createdAt) >= ?
     order by coalesce(lastUpdatedAt, createdAt) desc limit ?`,
    opts.since ?? 0,
    // Over-fetch so that hiding superseded copies still fills the list.
    opts.limit * 2,
  );
  const byId = new Map<string, ChatSummary>();
  for (const r of rows) {
    const s = toSummary(r);
    byId.set(s.id, s);
  }

  const agentHostDir = findAgentHostDir(db.filePath);
  if (agentHostDir) {
    const index = loadDaemonIndex(agentHostDir);
    for (const s of listAgentHostChats(agentHostDir, { since: opts.since }, index)) {
      byId.set(s.id, mergeSummary(byId.get(s.id), s)!);
    }
    for (const subId of index.subagentIds) byId.delete(subId);
  }

  const chats = [...byId.values()]
    .sort((a, b) => (b.lastUpdatedAt || b.createdAt) - (a.lastUpdatedAt || a.createdAt))
    .slice(0, opts.limit * 2);

  const groups = new Map<string, ChatSummary[]>();
  for (const c of chats) {
    const first =
      (agentHostDir && hasAgentHostSession(agentHostDir, c.id) ? agentHostFirstBubbleId(agentHostDir, c.id) : undefined) ??
      firstBubbleId(db, c.id);
    if (!first) continue;
    groups.set(first, [...(groups.get(first) ?? []), c]);
  }

  const hidden = new Set<string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.createdAt - b.createdAt);
    group.forEach((c, i) => {
      const older = group.slice(0, i);
      c.predecessorIds = older.filter((o) => o.isArchived).map((o) => o.id);
      c.inheritsFrom = older.filter((o) => !o.isArchived).map((o) => o.id);
      if (c.isArchived && i < group.length - 1) hidden.add(c.id);
    });
  }
  for (const c of chats) {
    if (c.wasMoved && !c.predecessorIds?.length) {
      const prev = findPredecessors(db, c);
      c.predecessorIds = prev;
      prev.forEach((p) => hidden.add(p));
    }
  }
  return chats.filter((c) => !hidden.has(c.id)).slice(0, opts.limit);
}

export function sharedHistory(db: Db, chatId: string): { userBubbleIds: string[]; subagentIds: string[] } {
  const agentHostDir = findAgentHostDir(db.filePath);
  if (agentHostDir && hasAgentHostSession(agentHostDir, chatId)) {
    const host = agentHostSharedHistory(agentHostDir, chatId);
    if (host) return host;
  }
  const data = loadComposerData(db, chatId);
  return {
    userBubbleIds: loadHeaders(db, chatId, data)
      .filter((h) => num(h?.type) === 1 && str(h?.bubbleId))
      .map((h) => String(h.bubbleId)),
    subagentIds: Array.isArray(data?.subagentComposerIds) ? data.subagentComposerIds.map(String) : [],
  };
}

export function getChatSummary(db: Db, id: string): ChatSummary | undefined {
  const rows = db.all(`select ${HEADER_COLUMNS} from composerHeaders where composerId = ?`, id);
  const vscdb = rows[0] ? toSummary(rows[0]) : undefined;
  const agentHostDir = findAgentHostDir(db.filePath);
  const host = agentHostDir ? getAgentHostChatSummary(agentHostDir, id) : undefined;
  return mergeSummary(vscdb, host);
}

export function chatChangeStamp(db: Db, chat: ChatSummary): string {
  const agentHostDir = findAgentHostDir(db.filePath);
  const hostStamp = agentHostDir ? agentHostChangeStamp(agentHostDir, chat.id) : undefined;
  if (hostStamp !== undefined) {
    return `ah:${hostStamp}:${(chat.inheritsFrom ?? []).join(',')}`;
  }
  const rows = db.all(`select length(value) n from cursorDiskKV where key = ?`, `composerData:${chat.id}`);
  return `${chat.lastUpdatedAt}:${rows[0]?.n ?? 0}:${(chat.inheritsFrom ?? []).join(',')}`;
}

// Moving a chat to another workspace copies it into a new record and archives the old one,
// so the new record's earlier messages may only have full data in the old record.
export function findPredecessors(db: Db, chat: ChatSummary, depth = 4): string[] {
  if (!chat.wasMoved || depth === 0) return [];
  const rows = db.all(
    `select ${HEADER_COLUMNS} from composerHeaders
     where composerId != ? and createdAt < ? and lastUpdatedAt between ? and ?
       and json_extract(value, '$.name') = ?
     order by lastUpdatedAt desc limit 1`,
    chat.id,
    chat.createdAt,
    chat.createdAt - MOVE_MATCH_WINDOW_MS,
    chat.createdAt + MOVE_MATCH_WINDOW_MS,
    chat.name,
  );
  if (!rows[0]) return [];
  const prev = toSummary(rows[0]);
  return [prev.id, ...findPredecessors(db, prev, depth - 1)];
}

interface BubbleRow {
  type?: number;
  textChars: number;
  thinkingChars: number;
  thinkingMs?: number;
  argsChars: number;
  toolCallId?: string;
  modelName?: string;
  ctx?: number;
  startedAtMs?: number;
  completedAtMs?: number;
}

function loadBubbleRows(db: Db, chatId: string): Map<string, BubbleRow> {
  const prefix = `bubbleId:${chatId}:`;
  const rows = db.all(
    `select key,
       json_extract(v, '$.type') type,
       length(json_extract(v, '$.text')) textChars,
       length(json_extract(v, '$.thinking.text')) thinkingChars,
       json_extract(v, '$.thinkingDurationMs') thinkingMs,
       length(json_extract(v, '$.toolFormerData.rawArgs')) argsChars,
       json_extract(v, '$.toolFormerData.toolCallId') toolCallId,
       json_extract(v, '$.modelInfo.modelName') modelName,
       json_extract(v, '$.contextWindowStatusAtCreation.tokensUsed') ctx,
       json_extract(v, '$.createdAt') createdAt,
       json_extract(v, '$.startedAtMs') startedAtMs,
       json_extract(v, '$.completedAtMs') completedAtMs
     from (select key, cast(value as text) v from cursorDiskKV where key >= ? and key < ?)
     where json_valid(v)`,
    prefix,
    `bubbleId:${chatId};`,
  );
  const out = new Map<string, BubbleRow>();
  for (const r of rows) {
    out.set(String(r.key).slice(prefix.length), {
      type: num(r.type),
      textChars: num(r.textChars) ?? 0,
      thinkingChars: num(r.thinkingChars) ?? 0,
      thinkingMs: num(r.thinkingMs),
      argsChars: num(r.argsChars) ?? 0,
      toolCallId: str(r.toolCallId),
      modelName: str(r.modelName),
      ctx: num(r.ctx),
      startedAtMs: num(r.startedAtMs) ?? isoToMs(r.createdAt),
      completedAtMs: num(r.completedAtMs),
    });
  }
  return out;
}

function loadComposerData(db: Db, chatId: string): any {
  const rows = db.all(`select cast(value as text) v from cursorDiskKV where key = ?`, `composerData:${chatId}`);
  return rows[0] ? parseJson(rows[0].v) : undefined;
}

function loadHeaders(db: Db, chatId: string, data: any): any[] {
  const chunkCount = num(data?.headerLog?.chunkCount);
  if (chunkCount) {
    const out: any[] = [];
    for (let i = 0; i < chunkCount; i++) {
      const key = `composerConvHeaders:${chatId}:${String(i).padStart(6, '0')}`;
      const rows = db.all(`select cast(value as text) v from cursorDiskKV where key = ?`, key);
      const chunk = rows[0] ? parseJson(rows[0].v) : undefined;
      if (Array.isArray(chunk)) out.push(...chunk);
    }
    if (out.length) return out;
  }
  return Array.isArray(data?.fullConversationHeadersOnly) ? data.fullConversationHeadersOnly : [];
}

const NON_FIXED_CATEGORY = /conversation|summar/i;

export function loadChat(db: Db, summary: ChatSummary): ChatRecord | undefined {
  const agentHostDir = findAgentHostDir(db.filePath);
  if (agentHostDir && hasAgentHostSession(agentHostDir, summary.id)) {
    const fallback = loadVscdbChat(db, summary);
    return loadAgentHostChat(agentHostDir, summary, fallback);
  }
  return loadVscdbChat(db, summary);
}

function loadVscdbChat(db: Db, summary: ChatSummary): ChatRecord | undefined {
  const data = loadComposerData(db, summary.id);
  if (!data) return undefined;

  const predecessorIds = summary.predecessorIds ?? findPredecessors(db, summary);
  const rows = loadBubbleRows(db, summary.id);
  const fallbackRows = predecessorIds.map((id) => loadBubbleRows(db, id));
  const rowFor = (bubbleId: string) => rows.get(bubbleId) ?? fallbackRows.map((m) => m.get(bubbleId)).find(Boolean);

  const messages: Message[] = [];
  for (const h of loadHeaders(db, summary.id, data)) {
    const bubbleId = str(h?.bubbleId);
    if (!bubbleId) continue;
    const g = h.grouping ?? {};
    const row = rowFor(bubbleId);
    const type = num(h.type) ?? row?.type;
    const toolCallId = str(g.toolCallId) ?? row?.toolCallId;
    messages.push({
      bubbleId,
      isUser: type === 1,
      hasThinking: g.hasThinking === true || (row?.thinkingChars ?? 0) > 0,
      hasText: g.hasText === true || (row?.textChars ?? 0) > 0,
      isTool: Boolean(toolCallId) || num(g.capabilityType) === 15,
      hasRow: Boolean(row),
      startedAtMs: num(h.startedAtMs) ?? row?.startedAtMs ?? isoToMs(h.createdAt),
      completedAtMs: num(h.completedAtMs) ?? row?.completedAtMs,
      thinkingDurationMs: num(g.thinkingDurationMs) ?? row?.thinkingMs,
      toolCallId,
      textChars: row?.textChars ?? 0,
      thinkingChars: row?.thinkingChars ?? 0,
      argsChars: row?.argsChars ?? 0,
      modelName: row?.modelName,
      contextTokensAtCreation: row?.ctx,
    });
  }

  const subagentIds = new Set<string>(Array.isArray(data.subagentComposerIds) ? data.subagentComposerIds : []);
  for (const id of predecessorIds) {
    const prev = loadComposerData(db, id);
    for (const s of Array.isArray(prev?.subagentComposerIds) ? prev.subagentComposerIds : []) subagentIds.add(s);
  }

  const params: Record<string, string> = {};
  const selected = data.modelConfig?.selectedModels?.[0];
  for (const p of Array.isArray(selected?.parameters) ? selected.parameters : []) {
    if (p?.id) params[String(p.id)] = String(p.value);
  }

  const categories: any[] = Array.isArray(data.promptTokenBreakdown?.categories) ? data.promptTokenBreakdown.categories : [];
  const fixed = categories
    .filter((c) => !NON_FIXED_CATEGORY.test(String(c?.id ?? '')))
    .reduce((sum, c) => sum + (num(c?.estimatedTokens) ?? 0), 0);

  return {
    summary,
    modelName: str(selected?.modelId) ?? str(data.modelConfig?.modelName),
    modelParams: params,
    maxMode: data.modelConfig?.maxMode === true,
    contextTokensUsed: num(data.contextTokensUsed),
    contextTokenLimit: num(data.contextTokenLimit),
    fixedOverheadTokens: fixed || undefined,
    subagentIds: [...subagentIds],
    messages,
    predecessorIds,
  };
}
