import { Calibration } from './calibration';
import { ChatEstimate, TurnEstimate } from './estimate';

export function usd(v: number): string {
  if (v > 0 && v < 0.01) return '<$0.01';
  if (v >= 100) return `$${v.toFixed(0)}`;
  return `$${v.toFixed(2)}`;
}

export function tokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(Math.round(n));
}

export function costLine(e: ChatEstimate): string {
  const parts: string[] = [];
  if (e.billedUsd > 0 || e.includedUsd === 0) parts.push(`≈ ${usd(e.billedUsd)}`);
  if (e.includedUsd > 0) parts.push(`${e.billedUsd > 0 ? '+ ' : '≈ '}${usd(e.includedUsd)} pool`);
  return parts.join(' ');
}

function time(ms: number | undefined, withDate: boolean): string {
  if (ms === undefined) return '';
  const d = new Date(ms);
  const clock = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (!withDate) return clock;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${clock}`;
}

function spansDays(e: ChatEstimate): boolean {
  const times = e.turns.flatMap((t) => [t.startMs, t.endMs]).filter((ms): ms is number => ms !== undefined);
  if (times.length < 2) return false;
  const day = (ms: number) => new Date(ms).toDateString();
  return day(Math.min(...times)) !== day(Math.max(...times));
}

export const ESTIMATE_METHOD_NOTE =
  'How this is estimated: each agent step is one model call. Context size is interpolated between the snapshots Cursor stores at each of your messages and for the chat. ' +
  'Context the provider cached on the previous call (same model, within the cache lifetime) is priced as a cache read, the rest as input or cache write. ' +
  'Output is estimated from stored text, reasoning, and tool arguments. Included-pool models (Grok, Composer) show pool consumption, not money.';

export function factorSummary(c: Calibration): string {
  const keys = new Set([...Object.keys(c.factors), ...Object.keys(c.cacheTtls ?? {})]);
  return [...keys]
    .map((k) => {
      const factor = c.factors[k] ? ` ×${c.factors[k].factor.toFixed(2)}` : '';
      const ttl = c.cacheTtls?.[k] ? ` (cache ${c.cacheTtls[k].minutes} min)` : '';
      return `${k}${factor}${ttl}`;
    })
    .join(', ');
}

export function calibrationLine(c: Calibration | undefined, uncalibrated = 'Not calibrated'): string {
  if (!c) return uncalibrated;
  return `Calibrated ${new Date(c.importedAt).toLocaleDateString()}: ${factorSummary(c)}`;
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => HTML_ESCAPES[c]);
}

const TURN_HEADERS = ['Turn', 'Time', 'Model', 'Calls', 'Context', 'Cached in', 'Fresh in', 'Out', 'Cost'];

function turnCells(t: TurnEstimate, withDate: boolean): string[] {
  return [
    String(t.index),
    time(t.startMs, withDate),
    `${t.model}${t.fast ? ' fast' : ''}${t.knownPrice ? '' : ' (no price)'}${t.included ? ' · pool' : ''}`,
    String(t.calls.length),
    `${tokens(t.startContext)} → ${tokens(t.endContext)}${t.compacted ? ' (compacted)' : ''}`,
    tokens(t.cachedTokens),
    tokens(t.freshTokens),
    tokens(t.outputTokens),
    `${usd(t.costUsd)}${t.factor !== 1 ? ` (×${t.factor.toFixed(2)})` : ''}${t.inherited ? ' (shared)' : ''}`,
  ];
}

function sectionTitle(e: ChatEstimate, depth: number): string {
  if (depth === 0) return e.chat.name;
  return `Subagent: ${e.chat.name}${e.chat.subagentType ? ` (${e.chat.subagentType})` : ''}`;
}

function summarySentence(e: ChatEstimate, bold: (s: string) => string): string {
  return `Billed estimate ${bold(usd(e.billedUsd))}, included-pool estimate ${bold(usd(e.includedUsd))}, ${e.modelCalls} model calls.`;
}

function sharedNote(e: ChatEstimate): string | undefined {
  if (e.inheritedUsd <= 0) return undefined;
  return `Turns marked "shared" (${usd(e.inheritedUsd)}) were copied from the chat this one was forked from and are counted there.`;
}

function unknownModelsNote(e: ChatEstimate): string | undefined {
  if (!e.unknownModels.length) return undefined;
  return `No price for ${e.unknownModels.join(', ')}; priced with a fallback. Add them under priceOverrides.`;
}

function breakdownSection(e: ChatEstimate, depth: number): string {
  const h = depth === 0 ? 'h1' : 'h2';
  const withDate = spansDays(e);
  const row = (t: TurnEstimate) =>
    `<tr class="${t.inherited ? 'shared' : ''}">${turnCells(t, withDate).map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`;
  const note = sharedNote(e);
  return [
    `<${h}>${escapeHtml(sectionTitle(e, depth))}</${h}>`,
    `<p>${summarySentence(e, (s) => `<b>${escapeHtml(s)}</b>`)}</p>`,
    e.turns.length
      ? `<table><thead><tr>${TURN_HEADERS.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${e.turns.map(row).join('\n')}</tbody></table>`
      : '',
    note ? `<p class="note">${escapeHtml(note)}</p>` : '',
    ...e.subagents.map((s) => breakdownSection(s, depth + 1)),
  ].join('\n');
}

export function breakdownHtml(e: ChatEstimate, notes: string[]): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(e.chat.name)} · cost</title>
<style>
body{font:14px -apple-system,system-ui,sans-serif;margin:2rem;max-width:72rem;color:#222}
table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}
th,td{padding:.35rem .6rem;border-bottom:1px solid #ddd;text-align:right;white-space:nowrap}
th:nth-child(3),td:nth-child(3){text-align:left}
tr.shared{color:#999}.note{color:#666}
@media (prefers-color-scheme:dark){body{background:#1e1e1e;color:#ddd}th,td{border-color:#444}}
</style></head><body>
${breakdownSection(e, 0)}
${[unknownModelsNote(e), ...notes].flatMap((n) => (n ? [`<p class="note">${escapeHtml(n)}</p>`] : [])).join('\n')}
</body></html>`;
}

export function breakdownMarkdown(e: ChatEstimate, depth = 0): string {
  const lines = [`${depth === 0 ? '##' : '###'} ${sectionTitle(e, depth)}`, '', summarySentence(e, (s) => `**${s}**`), ''];
  if (e.turns.length) {
    const withDate = spansDays(e);
    lines.push(`| ${TURN_HEADERS.join(' | ')} |`, '|---:|---|---|---:|---:|---:|---:|---:|---:|');
    for (const t of e.turns) lines.push(`| ${turnCells(t, withDate).join(' | ')} |`);
    lines.push('');
  }
  const shared = sharedNote(e);
  if (shared) lines.push(shared, '');
  for (const s of e.subagents) lines.push(breakdownMarkdown(s, depth + 1));
  const unknown = depth === 0 ? unknownModelsNote(e) : undefined;
  if (unknown) lines.push(unknown, '');
  return lines.join('\n');
}
