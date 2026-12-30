import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

export type Row = Record<string, unknown>;

export interface Db {
  readonly filePath?: string;
  all(sql: string, ...params: (string | number)[]): Row[];
  close(): void;
}

export function defaultDatabasePath(): string {
  const home = os.homedir();
  switch (process.platform) {
    case 'darwin':
      return path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    case 'win32':
      return path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    default:
      return path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
}

// Cursor writes this database continuously, so every connection is read-only.
export function openDb(file: string): Db {
  let sqlite: typeof import('node:sqlite') | undefined;
  try {
    sqlite = require('node:sqlite');
  } catch {
    sqlite = undefined;
  }
  if (sqlite) {
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    return {
      filePath: file,
      all: (sql, ...params) => db.prepare(sql).all(...params) as Row[],
      close: () => db.close(),
    };
  }
  return openCliDb(file);
}

function openCliDb(file: string): Db {
  const uri = `file:${encodeURI(file)}?mode=ro`;
  return {
    filePath: file,
    all(sql, ...params) {
      let i = 0;
      const bound = sql.replace(/\?/g, () => {
        const p = params[i++];
        return typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`;
      });
      const out = execFileSync('sqlite3', ['-json', uri, bound], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
      return out.trim() ? (JSON.parse(out) as Row[]) : [];
    },
    close() {},
  };
}
