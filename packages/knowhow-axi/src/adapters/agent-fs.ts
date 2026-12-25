// Local filesystem for agent config files. Every overwrite of an existing file first copies it to
// `<file>.knowhow-backup` (once: an existing backup is never replaced), and writes go temp-file + rename so a
// crash or a concurrently running agent never sees a half-written file.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const BACKUP_SUFFIX = ".knowhow-backup";

export interface AgentFs {
  read(file: string): string | undefined;
  write(file: string, content: string): void;
  exists(path: string): boolean;
  remove(file: string): void;
  rmdirIfEmpty(dir: string): void;
}

export function createAgentFs(): AgentFs {
  return {
    read: (file) => (existsSync(file) ? readFileSync(file, "utf8") : undefined),
    write(link, content) {
      mkdirSync(path.dirname(link), { recursive: true });
      // A symlinked config (dotfile managers) must be updated in place, not replaced by a regular file.
      const file = existsSync(link) ? realpathSync(link) : link;
      const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600;
      if (existsSync(file) && !existsSync(file + BACKUP_SUFFIX)) copyFileSync(file, file + BACKUP_SUFFIX);
      const tmp = `${file}.knowhow-tmp-${process.pid}`;
      writeFileSync(tmp, content, { mode });
      renameSync(tmp, file);
    },
    exists: (p) => existsSync(p),
    remove(file) {
      if (existsSync(file) && !existsSync(file + BACKUP_SUFFIX)) copyFileSync(file, file + BACKUP_SUFFIX);
      rmSync(file, { force: true });
    },
    rmdirIfEmpty(dir) {
      // The backup left by `remove` keeps the dir non-empty on purpose: it is the user's way back.
      if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
    },
  };
}
