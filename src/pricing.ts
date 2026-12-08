export interface Price {
  input: number;
  cacheWrite?: number;
  cacheRead: number;
  output: number;
  included?: boolean;
  longContextThreshold?: number;
  longContextMultiplier?: number;
  fastMultiplier?: number;
}

export interface PriceMatch {
  key: string;
  price: Price;
  known: boolean;
}

// Dollars per million tokens, from https://cursor.com/docs/models-and-pricing (December 2026).
// Included models draw from the plan's weekly pool; their dollar figure is pool consumption.
// Fast and the 500k context window are separate prices, not multipliers on whatever was sent:
// a request only costs the 500k rate when the chat's context window is set to 500k.
const GROK: Price = { input: 2, cacheRead: 0.5, output: 6, included: true };

export const BUILTIN_PRICES: Record<string, Price> = {
  'grok-4-7': GROK,
  'grok-4-7-fast': { input: 4, cacheRead: 1, output: 12, included: true },
  'grok-4-7-500k': { input: 4, cacheRead: 1, output: 12, included: true },
  'grok-4-7-500k-fast': { input: 6, cacheRead: 1.5, output: 18, included: true },
  'grok-4-6': GROK,
  'grok-4-6-fast': { input: 4, cacheRead: 1, output: 12, included: true },
  'grok-4-5': GROK,
  'grok-4-5-fast': { input: 4, cacheRead: 1, output: 18, included: true },
  'composer-2-5-fast': { input: 3, cacheRead: 0.5, output: 15, included: true },
  'composer-2-5': { input: 0.5, cacheRead: 0.2, output: 2.5, included: true },

  'claude-fable-5-2': { input: 8, cacheWrite: 10, cacheRead: 0.2, output: 40 },
  'claude-fable-5-1': { input: 10, cacheWrite: 12.5, cacheRead: 0.25, output: 50 },
  'claude-fable-5': { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 },
  'claude-opus-5-5': { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
  'claude-opus-5': { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 },
  'claude-opus-4-8': { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 },
  'claude-opus-4-7': { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 },
  'claude-sonnet-5-5': { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
  'claude-sonnet-5': { input: 2, cacheWrite: 2.5, cacheRead: 0.2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5 },
  'claude-4-7-opus': { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 },
  'claude-4-6-opus': { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 },
  'claude-4-6-sonnet': { input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 },
  'claude-4-5-opus': { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 },
  'claude-4-5-sonnet': { input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 },
  'claude-4-5-haiku': { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 },
  'claude-4-sonnet': { input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 },

  'gpt-6-2-astra': { input: 8, cacheWrite: 10, cacheRead: 0.4, output: 40 },
  'gpt-6-2-sol': { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
  'gpt-6-1-sol': { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
  'gpt-6-1-terra': { input: 1, cacheWrite: 1.25, cacheRead: 0.05, output: 5 },
  'gpt-6-astra': { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 },
  'gpt-6-sol': { input: 2, cacheWrite: 2.5, cacheRead: 0.2, output: 10 },
  'gpt-6-luna': { input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5 },

  'gemini-4-argon': { input: 4, cacheRead: 0.2, output: 20 },
  'gemini-4-carbon': { input: 4, cacheRead: 0.2, output: 20 },
  'gemini-4-hydrogen': { input: 1.5, cacheRead: 0.075, output: 7.5 },
  'gemini-4-neon': { input: 3, cacheRead: 0.15, output: 15 },
  'gemini-3-8-flash': { input: 0.75, cacheRead: 0.075, output: 3.75 },
  'gemini-3-7-flash': { input: 0.75, cacheRead: 0.075, output: 3.75 },
  'gemini-3-6-flash': { input: 1.5, cacheRead: 0.15, output: 7.5 },
  'gemini-3-5-flash': { input: 1.5, cacheRead: 0.15, output: 9 },
  'gemini-3-1-pro': { input: 2, cacheRead: 0.2, output: 12 },
  'gemini-3-pro': { input: 2, cacheRead: 0.2, output: 12 },

  'muse-wonder': { input: 4, cacheRead: 0.2, output: 20 },
  'muse-spark-1-3': { input: 1.25, cacheRead: 0.15, output: 4.25 },
  'kimi-k3': { input: 3, cacheRead: 0.3, output: 15 },
  'glm-5-3': { input: 1.4, cacheRead: 0.26, output: 4.4 },
};

const FALLBACK: Price = { input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 };

export const TEAM_TOKEN_RATE_PER_M = 0.25;
export const TEAM_TOKEN_RATE_EXEMPT_CACHE_READ = 0.1;

export function normalizeModel(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s._/]+/g, '-')
    .replace(/-+/g, '-');
}

// Model ids in chat records carry suffixes such as "-thinking" or "-high", so the longest
// table key that prefixes the normalized id wins.
export function lookupPrice(model: string | undefined, overrides: Record<string, Partial<Price>> = {}): PriceMatch {
  const id = normalizeModel(model ?? 'unknown');
  const table: Record<string, Price> = { ...BUILTIN_PRICES };
  for (const [k, v] of Object.entries(overrides)) {
    const key = normalizeModel(k);
    table[key] = { ...(table[key] ?? FALLBACK), ...v } as Price;
  }
  let best: string | undefined;
  for (const key of Object.keys(table)) {
    if ((id === key || id.startsWith(key + '-')) && (!best || key.length > best.length)) best = key;
  }
  if (best) return { key: best, price: table[best], known: true };
  return { key: id, price: FALLBACK, known: false };
}
