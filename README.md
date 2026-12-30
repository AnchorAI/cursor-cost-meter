# Cursor Cost Meter

See roughly what each Cursor chat has cost so far, while you work.

Cursor doesn't show cost per conversation. This tool reads Cursor's local chat records and estimates it from the model, the number of model calls, the context size, and prompt-cache reuse. You can calibrate it against your real usage export.

It comes in three forms that share the same estimator and calibration:

| Form | Windows | Linux | macOS | What you get |
|---|:---:|:---:|:---:|---|
| **Cursor extension** | ✓ | ✓ | ✓ | A status bar item for the current chat, and a **Chat Costs** list in the Explorer sidebar. |
| **Command line** | ✓ | ✓ | ✓ | Lists recent chats, or prints a breakdown for one chat. |
| **Menu bar** | – | – | ✓ | The latest chat's cost in the macOS menu bar, with every recent chat, its turns, and today's total in the dropdown. It needs [SwiftBar](https://github.com/swiftbar/SwiftBar). |

On Windows and Linux, use the extension. To see every chat rather than just this window's, set `cursorCostMeter.scope` to `all`.

> These are estimates, not your bill. The tool reads an undocumented local database, read-only. A Cursor update can change that format and break or skew the estimates. It sends nothing anywhere.

## Requirements

- Cursor, signed in and used on this machine.
- Node.js 22.13 or later and npm, to build the extension and run the command line. The extension itself runs inside Cursor and needs nothing else.
- For the menu bar only: macOS and SwiftBar (`brew install --cask swiftbar`).

## Install

```bash
git clone https://github.com/AnchorAI/cursor-cost-meter.git
cd cursor-cost-meter
npm install
```

### Cursor extension (all platforms)

```bash
npm run package
```

This builds `cursor-cost-meter-0.2.0.vsix`. Install it in Cursor in either of these ways:

- Open the Extensions view, click the **⋯** menu at the top, choose **Install from VSIX…**, and pick the file.
- Or, if the `cursor` command is on your PATH: `cursor --install-extension cursor-cost-meter-0.2.0.vsix`.

Then reload the window (Command Palette → **Developer: Reload Window**). The cost appears on the right of the status bar, and **Chat Costs** appears in the Explorer sidebar. The Agents Window has no status bar, so use an editor window, or the menu bar on macOS.

### Menu bar (macOS only)

```bash
npm run install-menubar
```

This compiles the project and writes a SwiftBar plugin to SwiftBar's plugin folder. If SwiftBar has no plugin folder yet, it uses `~/.cursor-cost-meter/swiftbar-plugins`. It then starts SwiftBar. The item refreshes every 10 seconds and whenever you open it.

The plugin runs the Node binary you installed with, by its full path. If you switch Node versions (for example with nvm), run `npm run install-menubar` again.

**Don't see it?** If the menu bar is crowded (especially on a MacBook with a notch), macOS hides items that don't fit, starting with the newest. Quit a few menu-bar apps, then hold ⌘ and drag the card icon further right. On macOS 26, also check that SwiftBar is allowed under System Settings → Menu Bar.

## Using it

### Reading the numbers

- `≈ $2.39` is the estimated charge for models billed per token, such as Claude, GPT and Gemini.
- `$0.92 pool` is the estimated consumption of your plan's included usage, for models such as Grok and Composer. It is not extra money.
- A turn is one message from you plus all the agent steps that followed. Each step is one model call.
- Subagent costs are added to the chat that started them.
- If you fork a chat, the copied turns are marked `(shared)` and counted only in the original chat.

### Extension

- Click the status bar item to open the current chat's breakdown. Hover over it for the last few turns.
- The **Chat Costs** view lists recent chats from this window. Expand a chat to see its turns.
- Commands (Command Palette): **Cost Meter: Refresh**, **Show Chat Cost Details**, **Import Usage CSV for Calibration**, **Reset Calibration**.

### Command line

```bash
npm run estimate                      # recent chats with cost, turns and model calls
npm run estimate -- --limit 50        # more chats
npm run estimate -- --chat <chat-id>  # Markdown breakdown of one chat
npm run estimate -- --csv usage.csv   # calibrate from a usage export
npm run estimate -- --team            # include the Teams/Enterprise token rate
```

### Menu bar (macOS)

- **Title:** the cost of the most recently active chat.
- **Each chat:** hover to see its last 12 turns (model, calls, cost) and its subagents. Click the chat, or **Open breakdown**, to open a full table in your browser.
- **Bottom of the menu:** today's total, calibration status, **Import usage CSV…**, **Reset calibration**, and a link to the usage dashboard.

## Calibration

The estimates can't see everything: hidden reasoning tokens, internal summarization calls, and exact cache behavior. Calibration corrects for that with your real usage.

1. Open the usage dashboard ([grok.com/dashboard/usage](https://grok.com/dashboard/usage)) and pick a date range covering chats that are still on this machine.
2. Export the usage table as CSV.
3. Import it from the extension (**Cost Meter: Import Usage CSV for Calibration**), the command line (`--csv`), or the macOS menu bar (**Import usage CSV…**).

Each billed row is matched to the local turn that was running at that time with the same model. For every model with at least two matched turns, the tool computes a correction factor (actual ÷ estimated, clamped between 0.1 and 10).

If the export has cache columns (cache write, input without cache write, and cache read), calibration also learns each model's **cache lifetime**: how long a chat can sit idle before the provider's prompt cache expires and the next message pays to send the whole context again. For each turn, it compares the idle time before the turn with whether the turn's first request re-sent the context. It then picks the cutoff that best separates the two. A learned lifetime needs at least 3 hits and 3 misses, and it's kept only if it makes the estimates track the bill more closely than the default. Otherwise the model keeps `cacheTtlMinutes`. The factors are saved to `calibration.json` in the tool's folder in your home directory (`~/.cursor-cost-meter` on macOS and Linux, `%USERPROFILE%\.cursor-cost-meter` on Windows), and all three forms use them. Re-import now and then.

## Settings

The extension uses Cursor settings under `cursorCostMeter.*`. The command line and menu bar read the same options from `config.json` in the same folder as the calibration. All keys are optional:

```json
{
  "recentChats": 15,
  "cacheTtlMinutes": 5,
  "charsPerToken": 4,
  "teamTokenRate": false,
  "priceOverrides": {
    "claude-opus-5-5": { "input": 4, "cacheWrite": 5, "cacheRead": 0.2, "output": 20 }
  },
  "databasePath": ""
}
```

| Key | Meaning |
|---|---|
| `recentChats` | How many chats to list. |
| `cacheTtlMinutes` | Assumed prompt-cache lifetime. A model call that starts later than this after the previous one is priced as uncached. A lifetime learned by calibration takes precedence for that model. |
| `charsPerToken` | Used to estimate output tokens from stored text. |
| `teamTokenRate` | Adds the $0.25 per million token rate that Teams and Enterprise plans pay on eligible third-party models. |
| `priceOverrides` | Prices in dollars per million tokens, by model id. Adds models or overrides the built-in table. `included: true` marks a model as pool usage. |
| `databasePath` | Cursor's `state.vscdb`, if it's not in the default location (below). |

Default database locations:

- **Windows:** `%APPDATA%\Cursor\User\globalStorage\state.vscdb`
- **Linux:** `~/.config/Cursor/User/globalStorage/state.vscdb`
- **macOS:** `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb`

Newer Cursor versions migrate chats into per-session SQLite databases managed by `agent-host-daemon` (`~/.grok/agent-host-daemon/sessions/` or `~/.cursor/agent-host-daemon/sessions/`). The tool discovers that directory automatically from `agent-host-import-ledger.json` next to `state.vscdb` (or those default locations) and merges both stores.

The extension also has `pollIntervalSeconds` (default 5) and `scope` (`window` or `all`).

## How the estimate works

For each turn, the tool reads the stored messages, reasoning, and tool calls and splits them into model calls: one per agent step. For each call it estimates:

- **Input:** the context size, interpolated between the snapshots Cursor stores at each of your messages and at the end of the chat (or reconstructed from stored prompt messages and compaction archive boundaries for `agent-host-daemon` sessions). Context the provider cached on the previous call is priced as a cache read, if the model is the same and the call starts within the cache lifetime (learned per model, or `cacheTtlMinutes`). The rest is priced as fresh input, or as a cache write where the provider charges for one.
- **Output:** stored text, reasoning, and tool arguments, converted to tokens. When the reasoning text isn't stored, it is estimated from how long the model spent reasoning.
- **Price:** the model's built-in or overridden price, times the calibration factor. Fast mode and Grok's 500k context window use their own prices, and only when the chat is set to them. A turn whose context was compacted is priced at the size it was compacted to, plus one read of the old context.

Moved chats are merged with their earlier copies so their history is counted once.

## Development

```bash
npm run compile   # TypeScript to out/
npm test          # unit tests
npm run watch
```

The code is in `src/`:

| File | Role |
|---|---|
| `db.ts` | Read-only SQLite access. |
| `store.ts` | Reads and merges chats and messages from `state.vscdb` and `agent-host-daemon`. |
| `agentHost.ts` | Reads per-session records from Cursor's `agent-host-daemon` store. |
| `estimate.ts` | Splits turns into model calls and prices them. |
| `pricing.ts` | Built-in price table. |
| `calibration.ts` | CSV parsing and correction factors. |
| `meter.ts` | Caching and subagents. |
| `shared.ts` | Config and calibration files. |
| `format.ts` | Text, Markdown, and HTML output. |
| `extension.ts`, `menubar.ts`, `cli.ts` | The three frontends. |

## Uninstall

- Extension: uninstall **Cursor Cost Meter** from the Extensions view.
- Menu bar: delete `cursor-cost.10s.sh` from SwiftBar's plugin folder, or quit SwiftBar.
- Data: delete the `.cursor-cost-meter` folder in your home directory.
