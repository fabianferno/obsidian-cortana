import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { setConfigDir, setLayout } from '../src/config/paths.js';
import { fsVaultOps } from '../src/vault/ops.js';
import { conventionsFile, draftConventions, surveyVault, writeConventions } from '../src/vault/conventions.js';
import { executeVaultActions } from '../src/agent/execute-actions.js';
import { parseAgentReply } from '../src/brain/actions.js';
import { Store } from '../src/store/store.js';

let vault: string;

function write(rel: string, text: string) {
  const file = path.join(vault, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const tagged = (...tags: string[]) => `---\ntags:\n${tags.map(t => `  - ${t}`).join('\n')}\n---\n# x\n`;

beforeEach(() => {
  vault = mkdtempSync(path.join(tmpdir(), 'vault-conv-'));
  setConfigDir('.obsidian');
  setLayout({ boardPath: 'Kanban.md', agentFolder: 'agent', captureFolder: 'Inbox', notesFolder: 'Notes', dailyFolder: 'Daily' });
  write('.obsidian/templates.json', '{"folder": "Templates"}');
  write('Notes/Maria.md', tagged('people'));
  write('Notes/Caleb.md', tagged('people', 'on/dev'));
  write('Notes/Dune.md', tagged('literature', 'state/todo'));
  write('Inbox/Idea.md', '# Idea\n');
  write('Projects/Cortana.md', tagged('projects'));
  write('Daily/2026-12-11.md', tagged('secret-daily-tag'));
  write('agent/memory.md', tagged('agent-tag'));
  write('Templates/Person.md', tagged('people'));
  write('Templates/Book.md', '# {{title}}\n');
  write('Templates/Scripted.md', '---\ntags:\n  - concept\n---\n<%* tR += "x" %>\n');
  write('Views/Reading List.base', 'filters:\n  and:\n    - file.hasTag("literature")\n    - \'tags.contains("state/todo")\'\n');
  write('Kanban.md', '## To Do\n');
});

afterEach(() => rmSync(vault, { recursive: true, force: true }));

describe('surveyVault', () => {
  it('counts folders and tags, leaving out daily notes, the agent folder and templates', () => {
    const s = surveyVault(vault);
    expect(s.folders).toEqual([
      { folder: 'Notes', notes: 3 },
      { folder: 'Inbox', notes: 1 },
      { folder: 'Projects', notes: 1 },
    ]);
    expect(s.tags[0]).toEqual({ tag: 'people', notes: 2 });
    const tags = s.tags.map(t => t.tag);
    expect(tags).toEqual(expect.arrayContaining(['literature', 'state/todo', 'on/dev', 'projects']));
    expect(tags).not.toContain('secret-daily-tag');
    expect(tags).not.toContain('agent-tag');
    expect(s.templatesFolder).toBe('Templates');
    expect(s.templates).toEqual([
      { name: 'Book.md', tags: [], fillable: true },
      { name: 'Person.md', tags: ['people'], fillable: true },
      { name: 'Scripted.md', tags: ['concept'], fillable: false },
    ]);
    expect(s.bases).toEqual([{ path: 'Views/Reading List.base', tags: ['literature', 'state/todo'] }]);
    expect(s.board).toBe('Kanban.md');
  });
});

describe('surveyVault tags', () => {
  it('leaves out one-off tags once the vault has more than ten', () => {
    for (let i = 0; i < 10; i++) write(`Notes/n${i}.md`, tagged(`t${i}`, `t${i}`.replace('t', 'u')));
    write('Notes/again.md', tagged('t0'));
    const tags = surveyVault(vault).tags.map(t => t.tag);
    expect(tags).toContain('t0');
    expect(tags).toContain('people');
    expect(tags).not.toContain('t1');
    expect(tags).not.toContain('on/dev');
  });
});

describe('draftConventions', () => {
  it('writes what it found, in plain markdown the user can edit', () => {
    const text = draftConventions(surveyVault(vault), '2026-12-11');
    expect(text).toContain('drafted it from the vault on 2026-12-11');
    expect(text).toContain('- `Inbox/` (1 note): quick capture');
    expect(text).toContain('- `Notes/` (3 notes): finished notes');
    expect(text).toContain('- `Projects/` (1 note)');
    expect(text).toContain('- `Daily/`: daily notes. Private');
    expect(text).toContain('- `people` (2 notes)');
    expect(text).toContain('- `Person.md`: people');
    expect(text).toContain('- `Book.md`: has no tag');
    expect(text).toContain('- `Scripted.md`: uses Templater script code');
    expect(text).toContain('- `Views/Reading List.base`: notes tagged literature, state/todo');
    expect(text).toContain('`Kanban.md` is the task board');
    expect(text).toContain('## Timeline');
    expect(text).not.toContain('secret-daily-tag');
    expect(/^[\x00-\x7f]*$/.test(text)).toBe(true);
  });

  it('leaves out a daily folder the vault does not have', () => {
    rmSync(path.join(vault, 'Daily'), { recursive: true, force: true });
    expect(draftConventions(surveyVault(vault), '2026-12-11')).not.toContain('`Daily/`');
  });

  it('suggests a tag per note when the vault has no tags yet', () => {
    rmSync(vault, { recursive: true, force: true });
    mkdirSync(vault);
    write('Hello.md', '# Hello\n');
    const text = draftConventions(surveyVault(vault), '2026-12-11');
    expect(text).toContain('No tags are in use yet.');
    expect(text).not.toContain('## Templates');
    expect(text).not.toContain('## Board');
  });
});

describe('writeConventions', () => {
  it('writes AGENTS.md and a CLAUDE.md that imports it', async () => {
    expect(conventionsFile(vault)).toBeNull();
    const written = await writeConventions(fsVaultOps(vault), vault, '2026-12-11');
    expect(written).toEqual(['AGENTS.md', 'CLAUDE.md']);
    expect(readFileSync(path.join(vault, 'AGENTS.md'), 'utf-8')).toContain('# AGENTS.md');
    expect(readFileSync(path.join(vault, 'CLAUDE.md'), 'utf-8')).toBe('@AGENTS.md\n');
    expect(conventionsFile(vault)).toBe('AGENTS.md');
  });

  it('never touches a vault that already has either file', async () => {
    write('CLAUDE.md', '# Mine\n');
    expect(conventionsFile(vault)).toBe('CLAUDE.md');
    expect(await writeConventions(fsVaultOps(vault), vault, '2026-12-11')).toBeNull();
    expect(readFileSync(path.join(vault, 'CLAUDE.md'), 'utf-8')).toBe('# Mine\n');
    expect(existsSync(path.join(vault, 'AGENTS.md'))).toBe(false);
  });

  it('runs as an agent action, and refuses a second time', async () => {
    const { vaultActions } = parseAgentReply('Done.<actions>[{"type":"write_conventions"}]</actions>');
    const changes: string[] = [];
    const results = await executeVaultActions(vault, fsVaultOps(vault), new Store(), vaultActions, c => changes.push(`${c.kind} ${c.path}`));
    expect(results.filter(r => !r.ok)).toEqual([]);
    expect(changes).toEqual(['created AGENTS.md', 'created CLAUDE.md']);
    const again = await executeVaultActions(vault, fsVaultOps(vault), new Store(), [{ type: 'write_conventions' }]);
    expect(again[0].ok).toBe(false);
    expect(again[0].text).toContain('already has AGENTS.md');
  });
});
