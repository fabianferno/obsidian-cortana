// vault/conventions.ts - the vault's own conventions file (AGENTS.md or CLAUDE.md at the root).
//
// The engines read it: Claude Code loads CLAUDE.md, Codex loads AGENTS.md, and the prompt
// tells every engine to follow whichever is there. A vault without one gets the plugin's
// defaults. On request the plugin drafts one from what is in the vault (folders, tags,
// templates, base filters, the board): AGENTS.md with the rules, and a CLAUDE.md that only
// imports it, so there is one file to edit. An existing file is never touched.

import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { getLayout } from '../config/paths.js';
import { listNotes, noteTags } from './notes.js';
import { canFillTemplate, templatesFolder } from './templates.js';
import type { VaultOps } from './ops.js';

export const CONVENTION_FILES = ['AGENTS.md', 'CLAUDE.md'];

/** The conventions file at the vault root (relative path), or null when there is none. */
export function conventionsFile(vaultPath: string): string | null {
  return CONVENTION_FILES.find(f => existsSync(path.join(vaultPath, f))) ?? null;
}

export interface VaultSurvey {
  /** Top-level folders by note count, most first. Daily, agent and templates folders are left out. */
  folders: Array<{ folder: string; notes: number }>;
  rootNotes: number;
  /** Tags by the number of notes that carry them, most first. Past ten, one-off tags are left out. */
  tags: Array<{ tag: string; notes: number }>;
  templatesFolder: string | null;
  templates: Array<{ name: string; tags: string[]; fillable: boolean }>;
  /** .base files and the tags their filters use. */
  bases: Array<{ path: string; tags: string[] }>;
  /** The board path when the board exists. */
  board: string | null;
  /** The daily notes folder when it exists. */
  daily?: string | null;
}

function read(file: string): string {
  try {
    return readFileSync(file, 'utf-8');
  } catch {
    return '';
  }
}

function findBases(vaultPath: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.base')) out.push(full);
    }
  };
  walk(vaultPath);
  return out.sort();
}

/** Tags a base's filters ask for: file.hasTag("x", "y") and tags.contains("x"). */
function baseTags(text: string): string[] {
  const tags = new Set<string>();
  for (const m of text.matchAll(/hasTag\(([^)]*)\)/g)) {
    for (const q of m[1].matchAll(/["']([^"']+)["']/g)) tags.add(q[1].replace(/^#/, ''));
  }
  for (const m of text.matchAll(/tags\.contains\(\s*["']([^"']+)["']/g)) tags.add(m[1].replace(/^#/, ''));
  return [...tags];
}

const byCount = <T extends { notes: number }>(key: (x: T) => string) => (a: T, b: T) =>
  b.notes - a.notes || key(a).localeCompare(key(b));

/** What is in the vault, for the conventions draft. Daily notes and the agent folder are never read. */
export function surveyVault(vaultPath: string): VaultSurvey {
  const layout = getLayout();
  const tplFolder = templatesFolder(vaultPath);
  const inTemplates = (rel: string) => !!tplFolder && (rel === tplFolder || rel.startsWith(`${tplFolder}/`));

  const folders = new Map<string, number>();
  const tags = new Map<string, number>();
  let rootNotes = 0;
  for (const file of listNotes(vaultPath)) {
    const rel = path.relative(vaultPath, file).split(path.sep).join('/');
    if (inTemplates(rel)) continue;
    const top = rel.includes('/') ? rel.split('/')[0] : '';
    if (!top) {
      if (CONVENTION_FILES.includes(rel) || rel === layout.boardPath) continue;
      rootNotes++;
    } else folders.set(top, (folders.get(top) ?? 0) + 1);
    for (const tag of new Set(noteTags(read(file)))) tags.set(tag, (tags.get(tag) ?? 0) + 1);
  }

  const templates: VaultSurvey['templates'] = [];
  if (tplFolder) {
    const dir = path.join(vaultPath, tplFolder);
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter(f => f.endsWith('.md')).sort();
    } catch {
      names = [];
    }
    for (const name of names) {
      const text = read(path.join(dir, name));
      templates.push({ name, tags: noteTags(text), fillable: canFillTemplate(text) });
    }
  }

  let tagList = [...tags].map(([tag, notes]) => ({ tag, notes })).sort(byCount(t => t.tag));
  if (tagList.length > 10) tagList = tagList.filter(t => t.notes > 1);

  return {
    folders: [...folders].map(([folder, notes]) => ({ folder, notes })).sort(byCount(f => f.folder)),
    rootNotes,
    tags: tagList.slice(0, 30),
    templatesFolder: tplFolder,
    templates,
    bases: findBases(vaultPath).map(f => ({
      path: path.relative(vaultPath, f).split(path.sep).join('/'),
      tags: baseTags(read(f)),
    })),
    board: existsSync(path.join(vaultPath, layout.boardPath)) ? layout.boardPath : null,
    daily: layout.dailyFolder && existsSync(path.join(vaultPath, layout.dailyFolder)) ? layout.dailyFolder : null,
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The AGENTS.md text for a survey. Plain markdown, ASCII, meant to be edited. */
export function draftConventions(s: VaultSurvey, today: string): string {
  const { captureFolder, notesFolder, dailyFolder, agentFolder } = getLayout();
  const count = new Map(s.folders.map(f => [f.folder, f.notes]));
  const role = (folder: string, what: string) =>
    `- \`${folder}/\`${count.has(folder) ? ` (${plural(count.get(folder) ?? 0, 'note')})` : ''}: ${what}`;

  const folders: string[] = [];
  if (captureFolder) folders.push(role(captureFolder, 'quick capture. New notes start here and move on when they are ready.'));
  if (notesFolder && notesFolder !== captureFolder) folders.push(role(notesFolder, 'finished notes.'));
  for (const f of s.folders) {
    if (f.folder === captureFolder || f.folder === notesFolder) continue;
    folders.push(`- \`${f.folder}/\` (${plural(f.notes, 'note')})`);
  }
  if (s.rootNotes) folders.push(`- The vault root holds ${plural(s.rootNotes, 'note')}.`);
  if (dailyFolder && s.daily === dailyFolder) folders.push(`- \`${dailyFolder}/\`: daily notes. Private: AIs never read or write them.`);
  if (agentFolder) folders.push(`- \`${agentFolder}/\`: Cortana's own files (personality, memory, log).`);
  if (s.templatesFolder) folders.push(`- \`${s.templatesFolder}/\`: note templates (below).`);

  const tags = s.tags.length
    ? ['Tags in use, most common first. Use these; do not invent new ones.', ...s.tags.map(t => `- \`${t.tag}\` (${plural(t.notes, 'note')})`)]
    : ['No tags are in use yet. Give each new note one tag for what it is (people, projects,',
      'concept, meeting, literature, ...) and reuse the same tags from then on.'];

  const sections = [
    `# AGENTS.md

How this vault is organised, for any AI that works in it (Cortana, Claude Code, Codex and
others). Cortana drafted it from the vault on ${today}. It is yours: edit it freely, and every
AI here follows what it says.`,
    `## Folders\n\n${folders.join('\n')}`,
    `## Tags\n\n${tags.join('\n')}`,
  ];

  if (s.templates.length) {
    const lines = s.templates.map(t =>
      !t.fillable ? `- \`${t.name}\`: uses Templater script code, so it is not used for new notes.`
        : t.tags.length ? `- \`${t.name}\`: ${t.tags.join(', ')}`
          : `- \`${t.name}\`: has no tag, so it is not used for new notes. Add its type as the first tag to use it.`);
    sections.push(`## Templates\n\nA new note starts from the template in \`${s.templatesFolder}/\` whose first tag is its type.\n\n${lines.join('\n')}`);
  }
  if (s.bases.length) {
    const lines = s.bases.map(b => `- \`${b.path}\`${b.tags.length ? `: notes tagged ${b.tags.join(', ')}` : ''}`);
    sections.push(`## Views\n\nThese bases show notes by tag, so a new note needs the right tag to appear in them.\n\n${lines.join('\n')}`);
  }
  if (s.board) {
    sections.push(`## Board\n\n\`${s.board}\` is the task board (Kanban plugin). Cortana changes it only through its own\nactions, never by editing the file.`);
  }
  sections.push(`## Notes

- Never rewrite, paraphrase or tidy up lines the user wrote.
- Facts an AI adds go under \`## Timeline\` as dated lines with their source:
  \`- **YYYY-MM-DD** | what happened [Source: where it came from]\`
- Facts come from the user or the vault, never from an AI's own outside knowledge.`);

  return `${sections.join('\n\n')}\n`;
}

/**
 * Writes AGENTS.md (the draft) and CLAUDE.md (an import of it) at the vault root.
 * Null, writing nothing, when the vault already has either file.
 */
export async function writeConventions(ops: VaultOps, vaultPath: string, today: string): Promise<string[] | null> {
  if (conventionsFile(vaultPath)) return null;
  const draft = draftConventions(surveyVault(vaultPath), today);
  const written: string[] = [];
  const put = async (file: string, text: string) => {
    await ops.process(file, content => {
      if (content) return content;
      written.push(file);
      return text;
    });
  };
  await put('AGENTS.md', draft);
  await put('CLAUDE.md', '@AGENTS.md\n');
  return written;
}
