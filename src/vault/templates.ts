// vault/templates.ts - the user's own note templates, used when the agent makes a new note.
//
// The templates folder comes from Obsidian's core Templates plugin settings, or
// Templater's. A template is picked by type tag: the note action's noteType must be
// one of the template's frontmatter tags (a template whose FIRST tag matches wins).
// Its frontmatter, extra tags (say state/todo) and headings are kept as written, so
// the note shows up in the user's bases and views like one they made by hand.
// Templater templates work when they only use the common commands (title, dates,
// cursor); one with any other script code is skipped, never half-filled.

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

/** The text of the template for this type tag, or null. Templates with script code are skipped. */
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
    if (!canFillTemplate(text)) continue;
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

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];

/** Moment-style date format, the common tokens only. [Text] in brackets is kept as written. */
export function formatDate(d: Date, fmt: string): string {
  const tokens: Record<string, string> = {
    YYYY: String(d.getFullYear()),
    YY: String(d.getFullYear()).slice(-2),
    MMMM: MONTHS[d.getMonth()],
    MMM: MONTHS[d.getMonth()].slice(0, 3),
    MM: pad(d.getMonth() + 1),
    M: String(d.getMonth() + 1),
    DD: pad(d.getDate()),
    D: String(d.getDate()),
    dddd: DAYS[d.getDay()],
    ddd: DAYS[d.getDay()].slice(0, 3),
    HH: pad(d.getHours()),
    mm: pad(d.getMinutes()),
    ss: pad(d.getSeconds()),
  };
  return fmt.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|mm|ss/g,
    (t, literal?: string) => literal ?? tokens[t]);
}

// <% ... %>, with Templater's whitespace controls (<%- -%>, <%_ _%>).
const TEMPLATER_TAG = /<%([-_*]?)([\s\S]*?)[-_]?%>/g;
const DATE_CALL = /^tp\.(date\.(?:now|today|tomorrow|yesterday)|file\.creation_date|file\.last_modified_date)\(\s*(?:"([^"]*)"|'([^']*)')?\s*(?:,\s*(-?\d+)\s*)?\)$/;

/** The text for one Templater command, or null when it is not one this plugin can fill. */
function templaterValue(mode: string, expr: string, title: string, now: Date): string | null {
  if (mode === '*') return null;
  const e = expr.trim();
  if (e === 'tp.file.title') return title;
  if (/^tp\.file\.cursor\(\s*\d*\s*\)$/.test(e)) return '';
  const m = DATE_CALL.exec(e);
  if (!m) return null;
  const [, fn, dq, sq, offset] = m;
  const format = dq ?? sq;
  const days = fn === 'date.tomorrow' ? 1 : fn === 'date.yesterday' ? -1 : fn === 'date.now' ? Number(offset ?? 0) : 0;
  if (offset && fn !== 'date.now') return null;
  const d = new Date(now);
  d.setDate(d.getDate() + days);
  return formatDate(d, format || (fn.startsWith('file.') ? 'YYYY-MM-DD HH:mm' : 'YYYY-MM-DD'));
}

/** True when every Templater command in the text is one fillTemplate can fill. */
export function canFillTemplate(text: string): boolean {
  const now = new Date();
  for (const m of text.matchAll(TEMPLATER_TAG)) {
    if (templaterValue(m[1], m[2], '', now) === null) return false;
  }
  return true;
}

/**
 * Fills {{title}}, {{date}}, {{date:FORMAT}} and {{time}} (any case), as Obsidian's Templates
 * plugin does, and the common Templater commands (see canFillTemplate).
 */
export function fillTemplate(text: string, title: string, now: Date): string {
  return text
    .replace(TEMPLATER_TAG, (tag, mode: string, expr: string) => templaterValue(mode, expr, title, now) ?? tag)
    .replace(/\{\{\s*(title|date|time)\s*(?::([^}]*))?\}\}/gi, (_m, key: string, fmt?: string) => {
      const k = key.toLowerCase();
      if (k === 'title') return title;
      return formatDate(now, fmt?.trim() || (k === 'date' ? 'YYYY-MM-DD' : 'HH:mm'));
    });
}
