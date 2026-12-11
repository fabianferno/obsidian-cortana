// vault/setup.ts - first-run lookups: where this vault already keeps its board and daily notes,
// so a new user does not have to tell Cortana what Obsidian already knows.

import { closeSync, existsSync, openSync, readFileSync, readSync } from 'fs';
import path from 'path';
import { listNotes } from './notes.js';
import { asObject, asString, parseJson } from '../utils/json.js';

/** The folder Obsidian's Daily notes plugin writes to, if its settings name one that exists. */
export function obsidianDailyFolder(vaultPath: string, configDir: string): string | null {
  if (!configDir) return null;
  try {
    const raw = asObject(parseJson(readFileSync(path.join(vaultPath, configDir, 'daily-notes.json'), 'utf8')));
    const folder = (asString(raw.folder) ?? '').trim().replace(/^\/+|\/+$/g, '');
    return folder && existsSync(path.join(vaultPath, folder)) ? folder : null;
  } catch {
    return null;
  }
}

function head(file: string, bytes = 512): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.toString('utf8', 0, n);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Kanban plugin boards in the vault (notes whose frontmatter has `kanban-plugin:`), as vault paths. */
export function findBoards(vaultPath: string): string[] {
  const out: string[] = [];
  for (const file of listNotes(vaultPath)) {
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head(file).trimStart());
    if (front && /^kanban-plugin:/m.test(front[1])) {
      out.push(path.relative(vaultPath, file).split(path.sep).join('/'));
    }
  }
  return out.sort();
}
