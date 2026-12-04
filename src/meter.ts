import { Db } from './db';
import { ChatEstimate, estimateChat, EstimateOptions } from './estimate';
import { ChatSummary, getChatSummary, loadChat, sharedHistory } from './store';

const MAX_SUBAGENT_DEPTH = 3;

interface CacheEntry {
  stamp: string;
  estimate: ChatEstimate;
}

// Subagent records often keep an empty lastUpdatedAt while they run, so the record size is
// part of the change signal.
function changeStamp(db: Db, chat: ChatSummary): string {
  const rows = db.all(`select length(value) n from cursorDiskKV where key = ?`, `composerData:${chat.id}`);
  return `${chat.lastUpdatedAt}:${rows[0]?.n ?? 0}:${(chat.inheritsFrom ?? []).join(',')}`;
}

export class Meter {
  private cache = new Map<string, CacheEntry>();
  private optionsKey = '';

  constructor(private options: EstimateOptions) {}

  setOptions(options: EstimateOptions): void {
    this.options = options;
  }

  estimate(db: Db, chat: ChatSummary, depth = 0): ChatEstimate | undefined {
    const key = JSON.stringify(this.options);
    if (key !== this.optionsKey) {
      this.cache.clear();
      this.optionsKey = key;
    }

    const own = changeStamp(db, chat);
    const cached = this.cache.get(chat.id);
    const unchanged = cached?.stamp.startsWith(`${own}|`) === true;
    const record = unchanged ? undefined : loadChat(db, chat);
    if (!unchanged && !record) return cached?.estimate;

    const inheritedTurns = new Set<string>();
    const inheritedSubagents = new Set<string>();
    if (record) {
      for (const id of chat.inheritsFrom ?? []) {
        const shared = sharedHistory(db, id);
        shared.userBubbleIds.forEach((b) => inheritedTurns.add(b));
        shared.subagentIds.forEach((s) => inheritedSubagents.add(s));
      }
    }

    const subagentIds = record
      ? record.subagentIds.filter((id) => !inheritedSubagents.has(id))
      : cached!.estimate.subagents.map((s) => s.chat.id);
    const subagents: ChatEstimate[] = [];
    if (depth < MAX_SUBAGENT_DEPTH) {
      for (const id of subagentIds) {
        const summary = getChatSummary(db, id);
        const est = summary && this.estimate(db, summary, depth + 1);
        if (est) subagents.push(est);
      }
    }

    const stamp = `${own}|${subagents.map((s) => `${s.chat.id}@${s.estimatedAt}`).join(',')}`;
    if (cached && cached.stamp === stamp) return cached.estimate;

    const fresh = record ?? loadChat(db, chat);
    if (!fresh) return cached?.estimate;
    if (!record) {
      for (const id of chat.inheritsFrom ?? []) sharedHistory(db, id).userBubbleIds.forEach((b) => inheritedTurns.add(b));
    }
    const estimate = estimateChat(fresh, this.options, subagents, inheritedTurns);
    this.cache.set(chat.id, { stamp, estimate });
    return estimate;
  }
}
