// vault/templates.ts - the user's own note templates, used when the agent makes a new note.
//
// The templates folder comes from Obsidian's core Templates plugin settings, or
// Templater's. A template is picked by type tag: the note action's noteType must be
// one of the template's frontmatter tags (a template whose FIRST tag matches wins).
// Its frontmatter, extra tags (say state/todo) and headings are kept as written, so
// the note shows up in the user's bases and views like one they made by hand.

import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { getConfigDir } from '../config/paths.js';
import { noteTags } from './notes.js';
import { asObject, asString, parseJson } from '../utils/json.js';

function readSetting(file: string, key: string): string {
  try {
    return asString(asObject(parseJson(readFileSync(file, 'utf-8')))[key])?.trim() ?? '';
  } catch {
    return '';
  }
}

/** The templates folder, relative to the vault, or null when none is set. */
export function templatesFolder(vaultPath: string): string | null {
  if (!getConfigDir()) return null;
  const config = path.join(vaultPath, getConfigDir());
  const core = readSetting(path.join(config, 'templates.json'), 'folder');
  const templater = readSetting(path.join(config, 'plugins', 'templater-obsidian', 'data.json'), 'templates_folder');
  const folder = (core || templater).replace(/^\/+|\/+$/g, '');
  return folder || null;
}

/** The text of the template for this type tag, or null. Templater scripts (<% %>) are skipped. */
export function findTemplate(vaultPath: string, typeTag: string): string | null {
  const folder = templatesFolder(vaultPath);
  if (!folder || !typeTag) return null;
  const dir = path.join(vaultPath, folder);
  if (!existsSync(dir)) return null;
  let best: { text: string; first: boolean } | null = null;
  for (const name of readdirSync(dir).filter(f => f.endsWith('.md')).sort()) {
    let text: string;
    try {
      text = readFileSync(path.join(dir, name), 'utf-8');
    } catch {
      continue;
    }
    if (text.includes('<%')) continue;
    const tags = noteTags(text);
    if (!tags.includes(typeTag)) continue;
    if (tags[0] === typeTag) return text;
    best ??= { text, first: false };
  }
  return best?.text ?? null;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Moment-style date format, the common tokens only. */
export function formatDate(d: Date, fmt: string): string {
  const tokens: Record<string, string> = {
    YYYY: String(d.getFullYear()),
    MM: pad(d.getMonth() + 1),
    DD: pad(d.getDate()),
    HH: pad(d.getHours()),
    mm: pad(d.getMinutes()),
  };
  return fmt.replace(/YYYY|MM|DD|HH|mm/g, t => tokens[t]);
}

/** Fills {{title}}, {{date}}, {{date:FORMAT}} and {{time}} (any case), as Obsidian's Templates plugin does. */
export function fillTemplate(text: string, title: string, now: Date): string {
  return text.replace(/\{\{\s*(title|date|time)\s*(?::([^}]*))?\}\}/gi, (_m, key: string, fmt?: string) => {
    const k = key.toLowerCase();
    if (k === 'title') return title;
    return formatDate(now, fmt?.trim() || (k === 'date' ? 'YYYY-MM-DD' : 'HH:mm'));
  });
}
