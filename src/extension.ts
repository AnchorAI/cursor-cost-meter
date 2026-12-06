import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Calibration } from './calibration';
import { openDb } from './db';
import { ChatEstimate, EstimateOptions, TurnEstimate } from './estimate';
import { breakdownMarkdown, calibrationLine, costLine, ESTIMATE_METHOD_NOTE, tokens, usd } from './format';
import { Meter } from './meter';
import { Price } from './pricing';
import {
  clearCalibration,
  databasePath,
  ImportResult,
  importUsageCsv,
  optionsFromConfig,
  readCalibration,
  SharedConfig,
  writeCalibration,
} from './shared';
import { ChatSummary, listChats } from './store';

const DETAILS_SCHEME = 'cursor-cost-meter';
const EMPTY_WINDOW_ID = 'empty-window';
const UNCALIBRATED_NOTE =
  'Not calibrated. Run **Cost Meter: Import Usage CSV for Calibration** to correct estimates with your real usage.';

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(new Controller());
}

export function deactivate(): void {}

function config() {
  const c = vscode.workspace.getConfiguration('cursorCostMeter');
  const shared: SharedConfig = {
    cacheTtlMinutes: c.get<number>('cacheTtlMinutes', 5),
    charsPerToken: c.get<number>('charsPerToken', 4),
    teamTokenRate: c.get<boolean>('teamTokenRate', false),
    priceOverrides: c.get<Record<string, Partial<Price>>>('priceOverrides', {}),
    databasePath: c.get<string>('databasePath', ''),
  };
  return {
    ...shared,
    pollMs: Math.max(1, c.get<number>('pollIntervalSeconds', 5)) * 1000,
    scope: c.get<'window' | 'all'>('scope', 'window'),
    recentChats: Math.max(1, c.get<number>('recentChats', 25)),
  };
}

function options(calibration: Calibration | undefined): EstimateOptions {
  return optionsFromConfig(config(), calibration);
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'linux' ? norm(a) === norm(b) : norm(a).toLowerCase() === norm(b).toLowerCase();
}

function inThisWindow(chat: ChatSummary): boolean {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (!folders.length) return chat.workspaceId === EMPTY_WINDOW_ID;
  return chat.workspacePath !== undefined && folders.some((f) => samePath(f.uri.fsPath, chat.workspacePath!));
}

function findEstimate(list: ChatEstimate[], id: string): ChatEstimate | undefined {
  for (const e of list) {
    if (e.chat.id === id) return e;
    const sub = findEstimate(e.subagents, id);
    if (sub) return sub;
  }
  return undefined;
}

class Controller implements vscode.Disposable {
  private readonly status: vscode.StatusBarItem;
  private readonly tree = new ChatTree();
  private readonly output = vscode.window.createOutputChannel('Cost Meter');
  private readonly details = new DetailsProvider();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly meter: Meter;
  private estimates: ChatEstimate[] = [];
  private timer: NodeJS.Timeout | undefined;
  private busy = false;

  constructor() {
    this.meter = new Meter(options(undefined));
    this.status = vscode.window.createStatusBarItem('cursorCostMeter.status', vscode.StatusBarAlignment.Right, 100);
    this.status.name = 'Chat Cost';
    this.status.command = 'cursorCostMeter.showDetails';
    this.status.text = '$(credit-card) …';
    this.status.show();

    this.disposables.push(
      this.status,
      this.output,
      vscode.window.registerTreeDataProvider('cursorCostMeter.chats', this.tree),
      vscode.workspace.registerTextDocumentContentProvider(DETAILS_SCHEME, this.details),
      vscode.commands.registerCommand('cursorCostMeter.refresh', () => this.refresh()),
      vscode.commands.registerCommand('cursorCostMeter.showDetails', (arg?: string | ChatNode) => this.showDetails(arg)),
      vscode.commands.registerCommand('cursorCostMeter.importUsageCsv', () => this.importCsv()),
      vscode.commands.registerCommand('cursorCostMeter.resetCalibration', () => this.resetCalibration()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('cursorCostMeter')) return;
        this.schedule();
        this.refresh();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refresh()),
      vscode.window.onDidChangeWindowState((s) => s.focused && this.refresh()),
    );
    this.schedule();
    this.refresh();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.disposables.forEach((d) => d.dispose());
  }

  private schedule(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (vscode.window.state.focused) this.refresh();
    }, config().pollMs);
  }

  private refresh(): void {
    if (this.busy) return;
    this.busy = true;
    const c = config();
    try {
      // The menu bar and CLI can import a calibration too, so it is re-read from the shared file each time.
      const calibration = readCalibration();
      this.meter.setOptions(optionsFromConfig(c, calibration));
      const db = openDb(databasePath(c));
      try {
        const fetchLimit = c.scope === 'window' ? c.recentChats * 4 : c.recentChats;
        const chats = listChats(db, { limit: fetchLimit })
          .filter((chat) => c.scope === 'all' || inThisWindow(chat))
          .slice(0, c.recentChats);
        this.estimates = chats.flatMap((chat) => this.meter.estimate(db, chat) ?? []);
      } finally {
        db.close();
      }
      this.render(calibration);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[${new Date().toISOString()}] ${message}`);
      this.status.text = '$(warning) Cost meter';
      this.status.tooltip = `Could not read Cursor's chat records: ${message}`;
    } finally {
      this.busy = false;
    }
  }

  private render(calibration: Calibration | undefined): void {
    const current = this.estimates[0];
    this.details.update(this.estimates, calibration);
    this.tree.update(this.estimates);
    if (!current) {
      this.status.text = '$(credit-card) no chat';
      this.status.tooltip = 'No chats in this window yet.';
      return;
    }
    this.status.text = `$(credit-card) ${costLine(current)}`;
    this.status.tooltip = statusTooltip(current, calibration);
  }

  private async showDetails(arg?: string | ChatNode): Promise<void> {
    const id = typeof arg === 'string' ? arg : arg?.estimate.chat.id ?? this.estimates[0]?.chat.id;
    if (!id) {
      vscode.window.showInformationMessage('No chat to show yet.');
      return;
    }
    const uri = vscode.Uri.from({ scheme: DETAILS_SCHEME, path: `/${id}.md` });
    this.details.fire(uri);
    await vscode.commands.executeCommand('markdown.showPreview', uri);
  }

  private async importCsv(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { CSV: ['csv'] },
      title: 'Usage CSV exported from the Cursor dashboard',
    });
    if (!picked?.[0]) return;
    try {
      const text = await fs.readFile(picked[0].fsPath, 'utf8');
      const db = openDb(databasePath(config()));
      let imported: ImportResult;
      try {
        imported = importUsageCsv(db, text, options(undefined));
      } finally {
        db.close();
      }
      const { parsed, calibration } = imported;
      const entries = Object.entries(calibration.factors);
      if (!entries.length) {
        vscode.window.showWarningMessage(
          `No model had at least two matched turns (${calibration.rowsMatched} of ${parsed.rows.length} rows matched a local turn). ` +
            `Columns used: date "${parsed.columns.date}", model "${parsed.columns.model}", cost "${parsed.columns.cost ?? 'none'}".`,
        );
        return;
      }
      writeCalibration(calibration);
      this.refresh();
      const summary = [
        ...entries.map(([k, f]) => `${k} ×${f.factor.toFixed(2)} (${f.samples} turns, by ${f.basis})`),
        ...Object.entries(calibration.cacheTtls ?? {}).map(
          ([k, t]) => `${k} cache lifetime ${t.minutes} min (${t.hits} hits, ${t.misses} misses)`,
        ),
      ].join('; ');
      vscode.window.showInformationMessage(
        `Calibrated from ${calibration.rowsMatched} matched rows (${calibration.rowsUnmatched} had no local turn): ${summary}`,
      );
    } catch (err) {
      vscode.window.showErrorMessage(`CSV import failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async resetCalibration(): Promise<void> {
    clearCalibration();
    this.refresh();
    vscode.window.showInformationMessage('Cost meter calibration cleared.');
  }
}

function statusTooltip(e: ChatEstimate, c: Calibration | undefined): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**${e.chat.name}**\n\n`);
  md.appendMarkdown(`Billed models: **${usd(e.billedUsd)}** · Included pool: **${usd(e.includedUsd)}** · ${e.modelCalls} model calls\n\n`);
  const recent = e.turns.slice(-6);
  if (recent.length) {
    md.appendMarkdown('| Turn | Model | Calls | Context | Cost |\n|---:|---|---:|---:|---:|\n');
    for (const t of recent) {
      md.appendMarkdown(`| ${t.index} | ${t.model}${t.included ? ' · pool' : ''} | ${t.calls.length} | ${tokens(t.endContext)} | ${usd(t.costUsd)} |\n`);
    }
    md.appendMarkdown('\n');
  }
  if (e.subagents.length) {
    md.appendMarkdown(`Subagents: ${e.subagents.map((s) => `${s.chat.name} ${usd(s.billedUsd + s.includedUsd)}`).join(', ')}\n\n`);
  }
  md.appendMarkdown(`${calibrationLine(c, UNCALIBRATED_NOTE)}\n\nEstimate from local chat records, not your bill. Click for details.`);
  return md;
}

class DetailsProvider implements vscode.TextDocumentContentProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private estimates: ChatEstimate[] = [];
  private calibration: Calibration | undefined;

  update(estimates: ChatEstimate[], calibration: Calibration | undefined): void {
    this.estimates = estimates;
    this.calibration = calibration;
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === DETAILS_SCHEME) this.emitter.fire(doc.uri);
    }
  }

  fire(uri: vscode.Uri): void {
    this.emitter.fire(uri);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const id = uri.path.replace(/^\//, '').replace(/\.md$/, '');
    const e = findEstimate(this.estimates, id);
    if (!e) return `Chat ${id} is not in the current list. Refresh or widen \`cursorCostMeter.scope\`.`;
    return [
      breakdownMarkdown(e),
      '---',
      calibrationLine(this.calibration, UNCALIBRATED_NOTE),
      '',
      ESTIMATE_METHOD_NOTE,
    ].join('\n');
  }
}

type Node = ChatNode | TurnNode;

class ChatNode {
  constructor(readonly estimate: ChatEstimate) {}
}

class TurnNode {
  constructor(readonly turn: TurnEstimate) {}
}

class ChatTree implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private estimates: ChatEstimate[] = [];

  update(estimates: ChatEstimate[]): void {
    this.estimates = estimates;
    this.emitter.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    if (!node) return this.estimates.filter((e) => e.turns.length > 0).map((e) => new ChatNode(e));
    if (node instanceof ChatNode) {
      return [...node.estimate.turns.map((t) => new TurnNode(t)), ...node.estimate.subagents.map((s) => new ChatNode(s))];
    }
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node instanceof ChatNode) {
      const e = node.estimate;
      const item = new vscode.TreeItem(
        e.chat.isSubagent ? `Subagent: ${e.chat.name}` : e.chat.name,
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = e.chat.id;
      item.description = costLine(e);
      item.contextValue = 'chat';
      item.iconPath = new vscode.ThemeIcon(e.chat.isSubagent ? 'hubot' : 'comment-discussion');
      item.tooltip = new vscode.MarkdownString(
        `${e.turns.length} turns, ${e.modelCalls} model calls. Updated ${new Date(e.chat.lastUpdatedAt).toLocaleString()}.`,
      );
      item.command = { command: 'cursorCostMeter.showDetails', title: 'Show details', arguments: [e.chat.id] };
      return item;
    }
    const t = node.turn;
    const item = new vscode.TreeItem(`Turn ${t.index} · ${t.model}`, vscode.TreeItemCollapsibleState.None);
    item.description = `${usd(t.costUsd)}${t.included ? ' pool' : ''}`;
    item.iconPath = new vscode.ThemeIcon('debug-stackframe-dot');
    item.tooltip = new vscode.MarkdownString(
      `${t.calls.length} model calls · context ${tokens(t.startContext)} → ${tokens(t.endContext)}${t.compacted ? ' (compacted)' : ''}\n\n` +
        `Cached input ${tokens(t.cachedTokens)} · fresh input ${tokens(t.freshTokens)} · output ${tokens(t.outputTokens)}` +
        (t.factor !== 1 ? `\n\nCalibration ×${t.factor.toFixed(2)}` : '') +
        (t.knownPrice ? '' : '\n\nNo price for this model; fallback price used.'),
    );
    return item;
  }
}
