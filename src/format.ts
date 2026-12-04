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
