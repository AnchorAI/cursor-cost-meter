import { ChatEstimate } from './estimate';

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

function time(ms?: number): string {
  if (ms === undefined) return '';
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

function breakdownSection(e: ChatEstimate, depth: number): string {
  const title = depth === 0 ? e.chat.name : `Subagent: ${e.chat.name}${e.chat.subagentType ? ` (${e.chat.subagentType})` : ''}`;
  const rows = e.turns
    .map((t) => {
      const model = `${t.model}${t.fast ? ' fast' : ''}${t.knownPrice ? '' : ' (no price)'}${t.included ? ' · pool' : ''}`;
      const ctx = `${tokens(t.startContext)} → ${tokens(t.endContext)}${t.compacted ? ' (compacted)' : ''}`;
      const cost = `${usd(t.costUsd)}${t.factor !== 1 ? ` (×${t.factor.toFixed(2)})` : ''}${t.inherited ? ' (shared)' : ''}`;
      return `<tr class="${t.inherited ? 'shared' : ''}"><td>${t.index}</td><td>${time(t.startMs)}</td><td>${escapeHtml(model)}</td><td>${t.calls.length}</td><td>${ctx}</td><td>${tokens(t.cachedTokens)}</td><td>${tokens(t.freshTokens)}</td><td>${tokens(t.outputTokens)}</td><td>${cost}</td></tr>`;
    })
    .join('\n');
  return [
    `<h${depth === 0 ? 1 : 2}>${escapeHtml(title)}</h${depth === 0 ? 1 : 2}>`,
    `<p>Billed estimate <b>${usd(e.billedUsd)}</b>, included-pool estimate <b>${usd(e.includedUsd)}</b>, ${e.modelCalls} model calls.</p>`,
    e.turns.length
      ? `<table><thead><tr><th>Turn</th><th>Time</th><th>Model</th><th>Calls</th><th>Context</th><th>Cached in</th><th>Fresh in</th><th>Out</th><th>Cost</th></tr></thead><tbody>${rows}</tbody></table>`
      : '',
    e.inheritedUsd > 0
      ? `<p class="note">Shared turns (${usd(e.inheritedUsd)}) were copied from the chat this one was forked from and are counted there.</p>`
      : '',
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
${notes.map((n) => `<p class="note">${escapeHtml(n)}</p>`).join('\n')}
</body></html>`;
}

export function breakdownMarkdown(e: ChatEstimate, depth = 0): string {
  const lines: string[] = [];
  const h = depth === 0 ? '##' : '###';
  const title = depth === 0 ? e.chat.name : `Subagent: ${e.chat.name}${e.chat.subagentType ? ` (${e.chat.subagentType})` : ''}`;
  lines.push(`${h} ${title}`, '');
  lines.push(
    `Billed estimate **${usd(e.billedUsd)}**, included-pool estimate **${usd(e.includedUsd)}**, ${e.modelCalls} model calls.`,
    '',
  );
  if (e.turns.length) {
    lines.push('| Turn | Time | Model | Calls | Context | Cached in | Fresh in | Out | Cost |');
    lines.push('|---:|---|---|---:|---:|---:|---:|---:|---:|');
    for (const t of e.turns) {
      const model = `${t.model}${t.fast ? ' fast' : ''}${t.knownPrice ? '' : ' (no price)'}${t.included ? ' · pool' : ''}`;
      const ctx = `${tokens(t.startContext)}→${tokens(t.endContext)}${t.compacted ? ' (compacted)' : ''}`;
      const cost = `${usd(t.costUsd)}${t.factor !== 1 ? ` (×${t.factor.toFixed(2)})` : ''}${t.inherited ? ' (shared)' : ''}`;
      lines.push(
        `| ${t.index} | ${time(t.startMs)} | ${model} | ${t.calls.length} | ${ctx} | ${tokens(t.cachedTokens)} | ${tokens(t.freshTokens)} | ${tokens(t.outputTokens)} | ${cost} |`,
      );
    }
    lines.push('');
  }
  if (e.inheritedUsd > 0) {
    lines.push(`Turns marked "shared" (${usd(e.inheritedUsd)}) were copied from the chat this one was forked from and are counted there.`, '');
  }
  for (const s of e.subagents) lines.push(breakdownMarkdown(s, depth + 1));
  if (depth === 0 && e.unknownModels.length) {
    lines.push(`No price for ${e.unknownModels.join(', ')}; priced with a fallback. Add them under \`cursorCostMeter.priceOverrides\`.`, '');
  }
  return lines.join('\n');
}
