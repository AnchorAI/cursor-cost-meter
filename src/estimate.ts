import { lookupPrice, normalizeModel, Price, TEAM_TOKEN_RATE_EXEMPT_CACHE_READ, TEAM_TOKEN_RATE_PER_M } from './pricing';
import { ChatRecord, ChatSummary, Message } from './store';

export interface EstimateOptions {
  cacheTtlMs: number;
  // Learned per price key by calibration; takes precedence over cacheTtlMs.
  cacheTtlByModel: Record<string, number>;
  charsPerToken: number;
  teamTokenRate: boolean;
  priceOverrides: Record<string, Partial<Price>>;
  factors: Record<string, number>;
}

export const DEFAULT_OPTIONS: EstimateOptions = {
  cacheTtlMs: 5 * 60 * 1000,
  cacheTtlByModel: {},
  charsPerToken: 4,
  teamTokenRate: false,
  priceOverrides: {},
  factors: {},
};

export interface CallEstimate {
  startMs?: number;
  endMs?: number;
  contextTokens: number;
  cachedTokens: number;
  freshTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface TurnEstimate {
  index: number;
  userBubbleId?: string;
  inherited: boolean;
  model: string;
  priceKey: string;
  knownPrice: boolean;
  included: boolean;
  fast: boolean;
  startMs?: number;
  endMs?: number;
  // Time between the previous call and this turn's first call, when both used the same model.
  idleMs?: number;
  startContext: number;
  endContext: number;
  compacted: boolean;
  calls: CallEstimate[];
  freshTokens: number;
  cachedTokens: number;
  outputTokens: number;
  rawCostUsd: number;
  factor: number;
  costUsd: number;
}

export interface ChatEstimate {
  chat: ChatSummary;
  turns: TurnEstimate[];
  subagents: ChatEstimate[];
  ownBilledUsd: number;
  ownIncludedUsd: number;
  billedUsd: number;
  includedUsd: number;
  inheritedUsd: number;
  modelCalls: number;
  unknownModels: string[];
  estimatedAt: number;
}

const DEFAULT_FIXED_OVERHEAD_TOKENS = 12_000;
const THINKING_TOKENS_PER_MS = 0.06;
const DEFAULT_TEXT_TOKENS = 150;
const DEFAULT_TOOL_ARGS_TOKENS = 80;
const PER_CALL_OVERHEAD_TOKENS = 20;
const TOOL_RESULT_GROWTH_TOKENS = 1_500;
const SAME_RESPONSE_GAP_MS = 1_500;

// Cursor numbers the parallel tool calls of one xAI response as call-<uuid>-<n>.
function responseGroup(toolCallId?: string): string | undefined {
  return toolCallId?.match(/^call-([0-9a-f-]{36})-\d+/i)?.[1];
}

export function segmentCalls(messages: Message[]): Message[][] {
  const calls: Message[][] = [];
  let cur: Message[] | undefined;
  let hasContent = false;
  let hasTool = false;
  let group: string | undefined;
  let lastToolStart: number | undefined;
  let maxCompleted: number | undefined;

  for (const m of messages) {
    if (m.isUser || !(m.hasThinking || m.hasText || m.isTool)) continue;
    let startNew = !cur;
    if (cur) {
      if (m.hasThinking && hasContent) {
        startNew = true;
      } else if (m.hasText && !m.isTool && hasTool) {
        startNew = true;
      } else if (m.isTool && hasTool) {
        const g = responseGroup(m.toolCallId);
        if (g && group) startNew = g !== group;
        else if (m.startedAtMs !== undefined && lastToolStart !== undefined)
          startNew =
            m.startedAtMs - lastToolStart > SAME_RESPONSE_GAP_MS &&
            (maxCompleted === undefined || m.startedAtMs >= maxCompleted);
        else startNew = true;
      }
    }
    if (startNew) {
      cur = [];
      calls.push(cur);
      hasContent = false;
      hasTool = false;
      group = undefined;
      lastToolStart = undefined;
      maxCompleted = undefined;
    }
    cur!.push(m);
    if (m.hasText || m.isTool) hasContent = true;
    if (m.isTool) {
      hasTool = true;
      group = group ?? responseGroup(m.toolCallId);
      if (m.startedAtMs !== undefined) lastToolStart = m.startedAtMs;
      if (m.completedAtMs !== undefined) maxCompleted = Math.max(maxCompleted ?? 0, m.completedAtMs);
    }
  }
  return calls;
}

function outputTokens(call: Message[], cpt: number): number {
  let tokens = PER_CALL_OVERHEAD_TOKENS;
  for (const m of call) {
    if (m.hasThinking) {
      tokens += m.thinkingChars > 0 ? m.thinkingChars / cpt : (m.thinkingDurationMs ?? 2_000) * THINKING_TOKENS_PER_MS;
    }
    if (m.hasText) tokens += m.hasRow ? m.textChars / cpt : DEFAULT_TEXT_TOKENS;
    if (m.isTool) tokens += m.hasRow ? m.argsChars / cpt : DEFAULT_TOOL_ARGS_TOKENS;
  }
  return Math.round(tokens);
}

function timeBounds(msgs: Message[]): { startMs?: number; endMs?: number } {
  let startMs: number | undefined;
  let endMs: number | undefined;
  for (const m of msgs) {
    if (m.startedAtMs !== undefined) startMs = Math.min(startMs ?? Infinity, m.startedAtMs);
    const end = m.completedAtMs ?? m.startedAtMs;
    if (end !== undefined) endMs = Math.max(endMs ?? 0, end);
  }
  return { startMs, endMs };
}

interface RawTurn {
  user?: Message;
  assistant: Message[];
}

function splitTurns(messages: Message[]): RawTurn[] {
  const turns: RawTurn[] = [];
  for (const m of messages) {
    if (m.isUser) turns.push({ user: m, assistant: [] });
    else if (turns.length) turns[turns.length - 1].assistant.push(m);
    else turns.push({ assistant: [m] });
  }
  return turns;
}

function contextWindowTokens(value: string | undefined): number | undefined {
  const m = value?.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)(k|m)?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return m[2] === 'm' ? n * 1_000_000 : m[2] === 'k' ? n * 1_000 : n;
}

// Fast and the 500k window are their own prices. The price key stays the base model, because
// usage exports name the model without those options and calibration matches on it.
function selectPrice(
  model: string,
  fast: boolean,
  context: string | undefined,
  overrides: EstimateOptions['priceOverrides'],
): { match: ReturnType<typeof lookupPrice>; fastMultiplier: number; windowTokens: number | undefined } {
  const base = lookupPrice(model, overrides);
  const windowTokens = contextWindowTokens(context);
  const baseKey = base.key;
  const candidates = [
    windowTokens !== undefined && windowTokens >= 500_000 && fast ? `${baseKey}-500k-fast` : undefined,
    windowTokens !== undefined && windowTokens >= 500_000 ? `${baseKey}-500k` : undefined,
    fast ? `${baseKey}-fast` : undefined,
  ].filter((c): c is string => c !== undefined);
  for (const candidate of candidates) {
    const variant = lookupPrice(candidate, overrides);
    if (variant.known && variant.key === normalizeModel(candidate)) {
      return { match: { ...base, price: variant.price }, fastMultiplier: 1, windowTokens };
    }
  }
  return { match: base, fastMultiplier: fast ? base.price.fastMultiplier ?? 1 : 1, windowTokens };
}

function callContext(
  start: number,
  end: number,
  index: number,
  count: number,
  cap: number | undefined,
  summarizedToFit: boolean,
): number {
  const ctx = summarizedToFit ? (index === 0 ? start : end) : start + ((end - start) * index) / count;
  return Math.round(cap !== undefined ? Math.min(ctx, cap) : ctx);
}

export function estimateChat(
  record: ChatRecord,
  opts: EstimateOptions = DEFAULT_OPTIONS,
  subagents: ChatEstimate[] = [],
  inheritedUserBubbles: ReadonlySet<string> = new Set(),
): ChatEstimate {
  const cpt = opts.charsPerToken;
  const raw = splitTurns(record.messages);
  const configured = record.modelName ? normalizeModel(record.modelName) : undefined;
  const turns: TurnEstimate[] = [];
  const unknown = new Set<string>();
  let prev: { key: string; ctx: number; endMs?: number } | undefined;

  raw.forEach((t, i) => {
    const model = t.user?.modelName ?? record.modelName ?? 'unknown';
    const normModel = normalizeModel(model);
    const sameAsConfigured = configured !== undefined && normModel.startsWith(configured);
    const fast = (sameAsConfigured && record.modelParams.fast === 'true') || /(?:^|-)fast$/.test(normModel);
    const { match, fastMultiplier, windowTokens } = selectPrice(model, fast, record.modelParams.context, opts.priceOverrides);
    const contextCap = sameAsConfigured ? windowTokens : undefined;
    if (!match.known) unknown.add(model);
    const price = match.price;

    const userTokens = (t.user?.textChars ?? 0) / cpt;
    const startContext =
      (t.user?.contextTokensAtCreation ??
        (i === 0 ? record.fixedOverheadTokens ?? DEFAULT_FIXED_OVERHEAD_TOKENS : turns[i - 1].endContext)) + userTokens;

    const segments = segmentCalls(t.assistant);
    const outs = segments.map((s) => outputTokens(s, cpt));
    const nextStart = raw[i + 1]?.user?.contextTokensAtCreation;
    let endContext =
      nextStart ??
      (i === raw.length - 1 && record.contextTokensUsed !== undefined
        ? record.contextTokensUsed
        : startContext + outs.reduce((a, b) => a + b, 0) + TOOL_RESULT_GROWTH_TOKENS * segments.length);
    const compacted = endContext < startContext;
    // A context larger than the model's window was summarized before the model could see it,
    // so only the summarization itself is priced at the window and the turn's calls at the result.
    const summarizedToFit = compacted && contextCap !== undefined && startContext > contextCap;

    const ttl = opts.cacheTtlByModel[match.key] ?? opts.cacheTtlMs;
    let idleMs: number | undefined;
    const calls: CallEstimate[] = segments.map((seg, j) => {
      const { startMs, endMs } = timeBounds(seg);
      const ctx = callContext(startContext, endContext, j, segments.length, contextCap, summarizedToFit);
      const gap = prev?.endMs === undefined || startMs === undefined ? undefined : startMs - prev.endMs;
      if (j === 0 && prev?.key === match.key) idleMs = gap;
      const cached = prev && prev.key === match.key && (gap === undefined || gap <= ttl) ? Math.min(prev.ctx, ctx) : 0;
      const fresh = ctx - cached;
      const out = outs[j];
      const longContext =
        price.longContextThreshold && ctx > price.longContextThreshold ? price.longContextMultiplier ?? 1 : 1;
      let usd =
        ((cached * price.cacheRead + fresh * (price.cacheWrite ?? price.input) + out * price.output) / 1e6) *
        longContext *
        fastMultiplier;
      if (opts.teamTokenRate && !price.included && price.cacheRead >= TEAM_TOKEN_RATE_EXEMPT_CACHE_READ) {
        usd += ((ctx + out) * TEAM_TOKEN_RATE_PER_M) / 1e6;
      }
      prev = { key: match.key, ctx, endMs: endMs ?? startMs };
      return { startMs, endMs, contextTokens: ctx, cachedTokens: cached, freshTokens: fresh, outputTokens: out, costUsd: usd };
    });

    const rawCost = calls.reduce((a, c) => a + c.costUsd, 0);
    const factor = opts.factors[match.key] ?? opts.factors['*'] ?? 1;
    const bounds = timeBounds([...(t.user ? [t.user] : []), ...t.assistant]);
    turns.push({
      index: i + 1,
      userBubbleId: t.user?.bubbleId,
      inherited: t.user !== undefined && inheritedUserBubbles.has(t.user.bubbleId),
      model,
      priceKey: match.key,
      knownPrice: match.known,
      included: price.included === true,
      fast,
      startMs: t.user?.startedAtMs ?? bounds.startMs,
      endMs: bounds.endMs,
      idleMs,
      startContext: Math.round(startContext),
      endContext: Math.round(endContext),
      compacted,
      calls,
      freshTokens: calls.reduce((a, c) => a + c.freshTokens, 0),
      cachedTokens: calls.reduce((a, c) => a + c.cachedTokens, 0),
      outputTokens: calls.reduce((a, c) => a + c.outputTokens, 0),
      rawCostUsd: rawCost,
      factor,
      costUsd: rawCost * factor,
    });
  });

  const own = turns.filter((t) => !t.inherited);
  const { billed: ownBilled, pool: ownIncluded } = splitCost(own);
  for (const s of subagents) for (const m of s.unknownModels) unknown.add(m);
  return {
    chat: record.summary,
    turns,
    subagents,
    ownBilledUsd: ownBilled,
    ownIncludedUsd: ownIncluded,
    billedUsd: ownBilled + subagents.reduce((a, s) => a + s.billedUsd, 0),
    includedUsd: ownIncluded + subagents.reduce((a, s) => a + s.includedUsd, 0),
    inheritedUsd: turns.filter((t) => t.inherited).reduce((a, t) => a + t.costUsd, 0),
    modelCalls: own.reduce((a, t) => a + t.calls.length, 0) + subagents.reduce((a, s) => a + s.modelCalls, 0),
    unknownModels: [...unknown],
    estimatedAt: Date.now(),
  };
}

export function splitCost(turns: TurnEstimate[]): { billed: number; pool: number } {
  let billed = 0;
  let pool = 0;
  for (const t of turns) {
    if (t.inherited) continue;
    if (t.included) pool += t.costUsd;
    else billed += t.costUsd;
  }
  return { billed, pool };
}
