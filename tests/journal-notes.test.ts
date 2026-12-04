import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { setConfigDir, setLayout } from '../src/config/paths.js';
import { captureToNote } from '../src/journal/capture.js';
import { handlePersonMention } from '../src/journal/people.js';
import { handleLiteratureMention } from '../src/journal/literature.js';
import { fsVaultOps } from '../src/vault/ops.js';
import { fillTemplate } from '../src/vault/templates.js';

let vault: string;
let neurons: string;

beforeEach(() => {
  vault = mkdtempSync(path.join(tmpdir(), 'vault-journal-'));
  setConfigDir('.obsidian');
  setLayout({ captureFolder: 'Synapses', notesFolder: 'Neurons', agentFolder: 'agent', dailyFolder: 'Daily' });
  neurons = path.join(vault, 'Neurons');
  mkdirSync(neurons, { recursive: true });
});

afterEach(() => {
  rmSync(vault, { recursive: true, force: true });
});

describe('captureToNote', () => {
  it('creates a new note in the capture folder with one type tag and a Timeline line', async () => {
    const res = await captureToNote(fsVaultOps(vault), vault, { title: 'Ambition debt', noteType: 'concept', text: 'every year you delay going big compounds', date: '2026-11-14' });
    expect(res.action).toBe('created');
    expect(res.filePath).toBe(path.join(vault, 'Synapses', 'Ambition debt.md'));
    expect(readFileSync(res.filePath, 'utf-8')).toBe(
      '---\ntags:\n  - concept\n---\n# Ambition debt\n\n## Timeline\n- **2026-11-14** | every year you delay going big compounds [Source: voice chat]\n\n##### References\n',
    );
  });

  it('adds a dated line to an existing note found by alias, leaving the user text alone', async () => {
    const file = path.join(neurons, 'Caleb Chanthi Raj.md');
    writeFileSync(file, '---\ntags:\n  - people\naliases:\n  - Caleb\n---\n# Caleb Chanthi Raj\n\n- Dean of LICET\n\n##### References\n');
    const res = await captureToNote(fsVaultOps(vault), vault, { title: 'Caleb', noteType: 'people', text: 'moving to Bangalore', date: '2026-11-14' });
    expect(res).toEqual({ action: 'appended', filePath: file });
    expect(readFileSync(file, 'utf-8')).toContain('- Dean of LICET\n\n## Timeline\n- **2026-11-14** | moving to Bangalore [Source: voice chat]\n\n##### References');
  });

  it('drops an invalid type tag and unsafe file name characters', async () => {
    const res = await captureToNote(fsVaultOps(vault), vault, { title: 'a/b: c?', noteType: 'Not A Tag', text: 'x' });
    expect(path.basename(res.filePath)).toBe('a b c.md');
    expect(readFileSync(res.filePath, 'utf-8').startsWith('# a b c')).toBe(true);
  });
});

describe('captureToNote with the vault templates', () => {
  const literatureTemplate = '---\ntags:\n  - literature\n  - state/todo\ngenre:\nauthor:\none-liner:\ntopics:\n---\n# {{Title}}\n\n\n\n\n##### References\n';

  function addTemplates(settings: { file: string; json: string }) {
    mkdirSync(path.join(vault, '.obsidian', 'plugins', 'templater-obsidian'), { recursive: true });
    writeFileSync(path.join(vault, '.obsidian', settings.file), settings.json);
    mkdirSync(path.join(vault, 'Meta', 'Templates'), { recursive: true });
    writeFileSync(path.join(vault, 'Meta', 'Templates', 'New Literature.md'), literatureTemplate);
    writeFileSync(path.join(vault, 'Meta', 'Templates', 'New Seedling.md'), '---\ntags:\naliases:\n---\n# {{title}}\n');
    writeFileSync(path.join(vault, 'Meta', 'Templates', 'Scripted.md'), '---\ntags:\n  - concept\n---\n# <% tp.file.title %>\n');
  }

  it('starts a new note from the template whose type tag matches, keeping its tags and properties', async () => {
    addTemplates({ file: 'templates.json', json: '{"folder": "Meta/Templates"}' });
    const res = await captureToNote(fsVaultOps(vault), vault, { title: 'Slate Star Codex', noteType: 'literature', text: 'saved to the reading list', date: '2026-11-21' });
    expect(res.action).toBe('created');
    expect(readFileSync(res.filePath, 'utf-8')).toBe(
      '---\ntags:\n  - literature\n  - state/todo\ngenre:\nauthor:\none-liner:\ntopics:\n---\n# Slate Star Codex\n\n## Timeline\n- **2026-11-21** | saved to the reading list [Source: voice chat]\n\n##### References\n',
    );
  });

  it('finds the folder in Templater settings too', async () => {
    addTemplates({ file: 'plugins/templater-obsidian/data.json', json: '{"templates_folder": "Meta/Templates"}' });
    const res = await captureToNote(fsVaultOps(vault), vault, { title: 'Dune', noteType: 'literature', text: 'x' });
    expect(readFileSync(res.filePath, 'utf-8')).toContain('  - state/todo');
  });

  it('falls back to the plain note when no template has the tag or the template is a Templater script', async () => {
    addTemplates({ file: 'templates.json', json: '{"folder": "Meta/Templates"}' });
    const res = await captureToNote(fsVaultOps(vault), vault, { title: 'Ambition debt', noteType: 'concept', text: 'x', date: '2026-11-14' });
    expect(readFileSync(res.filePath, 'utf-8')).toBe('---\ntags:\n  - concept\n---\n# Ambition debt\n\n## Timeline\n- **2026-11-14** | x [Source: voice chat]\n\n##### References\n');
  });
});

describe('fillTemplate', () => {
  it('fills title, date with a format, and time', () => {
    const now = new Date(2026, 10, 21, 9, 5);
    expect(fillTemplate('{{Title}} {{date}} {{date:DD/MM/YYYY}} {{time}}', 'Dune', now)).toBe('Dune 2026-11-21 21/11/2026 09:05');
  });
});

describe('older people and literature actions', () => {
  it('a person goes through capture', async () => {
    const res = await handlePersonMention(fsVaultOps(vault), 'Alice', 'met at conference', vault);
    expect(res.action).toBe('created');
    const body = readFileSync(res.filePath, 'utf-8');
    expect(body).toContain('  - people');
    expect(body).toContain('met at conference');
  });

  it('never overwrites a same-named note, whatever its tag', async () => {
    const file = path.join(neurons, 'Rust.md');
    writeFileSync(file, '---\ntags: [literature]\n---\n\n# Rust\n\nImportant existing content that must survive.\n');
    const res = await handlePersonMention(fsVaultOps(vault), 'Rust', 'someone named Rust', vault);
    expect(res.action).toBe('appended');
    const body = readFileSync(file, 'utf-8');
    expect(body).toContain('Important existing content that must survive.');
    expect(body).toContain('someone named Rust');
  });

  it('literature records the kind and source', async () => {
    const res = await handleLiteratureMention(fsVaultOps(vault), 'Dune', 'book', 'Herbert', 'great read', vault);
    const body = readFileSync(res.filePath, 'utf-8');
    expect(body).toContain('  - literature');
    expect(body).toContain('great read (book, Herbert)');
  });
});
