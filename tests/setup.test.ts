import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { findBoards, obsidianDailyFolder } from '../src/vault/setup.js';
import { setLayout } from '../src/config/paths.js';

function vault(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cortana-setup-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

describe('obsidianDailyFolder', () => {
  it("reads the folder from Obsidian's Daily notes settings", () => {
    const v = vault({ '.obsidian/daily-notes.json': '{"folder":"Journal/Days/","format":"YYYY-MM-DD"}', 'Journal/Days/2026-12-11.md': '' });
    expect(obsidianDailyFolder(v, '.obsidian')).toBe('Journal/Days');
  });

  it('gives nothing when the settings are missing, empty or name a folder that does not exist', () => {
    expect(obsidianDailyFolder(vault({}), '.obsidian')).toBeNull();
    expect(obsidianDailyFolder(vault({ '.obsidian/daily-notes.json': '{"folder":""}' }), '.obsidian')).toBeNull();
    expect(obsidianDailyFolder(vault({ '.obsidian/daily-notes.json': '{"folder":"Days"}' }), '.obsidian')).toBeNull();
    expect(obsidianDailyFolder(vault({ '.obsidian/daily-notes.json': 'not json' }), '.obsidian')).toBeNull();
  });
});

describe('findBoards', () => {
  it('finds notes with kanban-plugin frontmatter and nothing else', () => {
    setLayout({});
    const v = vault({
      'Tasks/Work.md': '---\n\nkanban-plugin: board\n\n---\n\n## To Do\n',
      'Home board.md': '---\nkanban-plugin: basic\ntags: [home]\n---\n',
      'Notes/About kanban.md': '# Kanban\n\nkanban-plugin: is a frontmatter key.\n',
      'Notes/Other.md': '---\ntags: [x]\n---\nkanban-plugin: board\n',
      '.obsidian/plugins/x/board.md': '---\nkanban-plugin: board\n---\n',
    });
    expect(findBoards(v)).toEqual(['Home board.md', 'Tasks/Work.md']);
  });
});
