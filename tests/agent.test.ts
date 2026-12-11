import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync, existsSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Agent, type AgentMessage, type AgentSettings } from '../src/agent/agent.js';
import { executeVaultActions, getPendingConfigEdit, PENDING_EDIT_KEY } from '../src/agent/execute-actions.js';
import { Store } from '../src/store/store.js';
import { fsVaultOps } from '../src/vault/ops.js';
import { setLayout, setVaultPath } from '../src/config/paths.js';
import { buildSystemPrompt } from '../src/brain/prompt-builder.js';
import { buildGraduationSystemPrompt } from '../src/agent/graduation.js';
import { loadAgentConfig } from '../src/config/loader.js';
import { suppressPulses, resumePulses } from '../src/checkins/scheduler.js';
import type { EngineEvent, EngineSession, TurnResult } from '../src/engines/types.js';
import { COMMANDS, matchCommands } from '../src/agent/commands.js';

const BOARD = ['## Backlog', '', '## To Do', '- [ ] Write intro ^aaa111', '- [ ] Gym ^bbb222', '', '## Doing', '', '## Done', ''].join('\n');

function makeVault(): string {
  const dir = join(tmpdir(), `agent-vault-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'Kanban.md'), BOARD, 'utf-8');
  return dir;
}

/** An engine that replies with canned text, streamed in small pieces, and records prompts. */
class FakeEngine implements EngineSession {
  readonly label = 'Fake';
  prompts: string[] = [];
  resets = 0;
  closed = false;
  constructor(public systemPrompt: string, private reply: (prompt: string) => string) {}
  async turn(prompt: string, onEvent: (e: EngineEvent) => void): Promise<TurnResult> {
    this.prompts.push(prompt);
    onEvent({ type: 'status', text: 'Reading a note' });
    const text = this.reply(prompt);
    for (let i = 0; i < text.length; i += 5) onEvent({ type: 'text', text: text.slice(i, i + 5) });
    return { interrupted: false };
  }
  interrupt() {}
  reset() { this.resets++; }
  close() { this.closed = true; }
}

const SETTINGS: AgentSettings = {
  checkpointTimes: { morning: '', midday: '', evening: '' },
  greetOnOpen: false,
  pulses: false,
  capture: true,
  graduate: false,
  graduatePerDay: 5,
};

describe('Agent', () => {
  let vault: string;
  let store: Store;
  let engines: FakeEngine[];
  let delivered: AgentMessage[];
  let reply: (p: string) => string;
  let agent: Agent;
  let readOnlyEngines: FakeEngine[];

  beforeEach(async () => {
    vault = makeVault();
    setVaultPath(vault);
    setLayout({});
    store = new Store();
    engines = [];
    delivered = [];
    reply = () => 'Hello there.';
    readOnlyEngines = [];
    agent = new Agent(vault, store, (sys, opts) => {
      const e = new FakeEngine(sys, (p) => reply(p));
      (opts?.readOnly ? readOnlyEngines : engines).push(e);
      return e;
    }, SETTINGS, (m) => delivered.push(m));
    await agent.start();
  });

  afterEach(() => {
    agent.stop();
    suppressPulses();
    resumePulses();
  });

  it('tells the engine to file things, and files a note action into the capture folder', async () => {
    reply = () => 'Filed it.<actions>[{"type":"note","title":"Ambition debt","noteType":"concept","text":"every year you delay going big compounds"}]</actions>';
    await agent.handleUserMessage('I call it ambition debt: every year you delay going big compounds');
    expect(engines[0].systemPrompt).toContain('{"type":"note"');
    expect(engines[0].systemPrompt).toContain('Filing (the note action)');
    const note = readFileSync(join(vault, 'Inbox', 'Ambition debt.md'), 'utf-8');
    expect(note).toContain('  - concept');
    expect(note).toContain('every year you delay going big compounds [Source: voice chat]');
  });

  it('reports the notes a turn touched: its own edits and its actions', async () => {
    mkdirSync(join(vault, 'Neurons'), { recursive: true });
    writeFileSync(join(vault, 'Neurons', 'Caleb.md'), '# Caleb\n');
    engines.length = 0;
    agent.stop();
    const seen: string[] = [];
    const editing = new Agent(vault, store, (sys) => {
      const e = new FakeEngine(sys, () => 'Done.<actions>[{"type":"note","title":"Ambition debt","noteType":"concept","text":"x"},{"type":"add_task","text":"Call Caleb","column":"To Do"}]</actions>');
      e.turn = async (prompt, onEvent) => {
        onEvent({ type: 'file', path: join(vault, 'Neurons', 'Caleb.md') });
        onEvent({ type: 'text', text: 'Done.<actions>[{"type":"note","title":"Ambition debt","noteType":"concept","text":"x"},{"type":"add_task","text":"Call Caleb","column":"To Do"}]</actions>' });
        return { interrupted: false };
      };
      return e;
    }, SETTINGS, (m) => delivered.push(m));
    const out = await editing.handleUserMessage('go', { onChange: (c) => seen.push(`${c.kind} ${c.path}`) });
    expect(out.changes).toEqual([
      { kind: 'updated', path: 'Neurons/Caleb.md' },
      { kind: 'created', path: 'Inbox/Ambition debt.md' },
      { kind: 'updated', path: 'Kanban.md' },
    ]);
    expect(seen).toEqual(['updated Neurons/Caleb.md', 'created Inbox/Ambition debt.md', 'updated Kanban.md']);
  });

  it('sends what is on screen with a reply, and a failing workspace never breaks the turn', async () => {
    agent.stop();
    const prompts: string[] = [];
    let fail = false;
    const watching = new Agent(vault, store, (sys) => {
      const e = new FakeEngine(sys, () => 'Sure.');
      e.turn = async (prompt, onEvent) => { prompts.push(prompt); onEvent({ type: 'text', text: 'Sure.' }); return { interrupted: false }; };
      return e;
    }, SETTINGS, (m) => delivered.push(m), undefined, () => {
      if (fail) throw new Error('no workspace');
      return { active: { path: 'Projects/Acme.md', kind: 'note', openForMin: 4 }, recent: [], obsidianFocused: true };
    });
    await watching.handleUserMessage('summarize this');
    expect(prompts[0]).toContain('- Open: "Projects/Acme.md" (4min)');
    fail = true;
    const out = await watching.handleUserMessage('and now?');
    expect(out.text).toBe('Sure.');
    expect(prompts[1]).not.toContain('# On screen');
    watching.stop();
  });

  it('checks drift once per focus session, and a SKIP answer says nothing', async () => {
    agent.stop();
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'], now: noon });
    try {
      const prompts: string[] = [];
      let answer = 'SKIP';
      const watching = new Agent(vault, store, (sys) => {
        const e = new FakeEngine(sys, () => answer);
        e.turn = async (prompt, onEvent) => { prompts.push(prompt); onEvent({ type: 'text', text: answer }); return { interrupted: false }; };
        return e;
      }, { ...SETTINGS, pulses: true }, (m) => delivered.push(m), undefined, () => ({
        recent: [], obsidianFocused: true, typing: [{ path: 'Ideas/Podcast.md', minutes: 12 }],
      }));
      await watching.start();
      const start = (text: string) => store.createFocusSession({
        taskText: text, rawTaskLine: `- [ ] ${text}`, estimatedMinutes: 60, estimateSource: 'user',
        startedAt: new Date(noon.getTime() - 30 * 60_000).toISOString(), deadlineAt: new Date(noon.getTime() + 30 * 60_000).toISOString(),
      });
      await start('Write Acme pitch');
      delivered.length = 0;

      await watching.checkDrift();
      expect(prompts.at(-1)).toContain('# Scheduled check-in: focus_drift');
      expect(prompts.at(-1)).toContain('- Focus timer: "Write Acme pitch" (running 30min)');
      expect(prompts.at(-1)).toContain('"Ideas/Podcast.md" (12min)');
      expect(delivered).toEqual([]);

      const turns = prompts.length;
      await watching.checkDrift();
      expect(prompts.length).toBe(turns);

      answer = 'Podcast notes have you, want to park Plan launch and switch the timer?';
      await start('Plan launch');
      await watching.checkDrift();
      expect(delivered.map(d => d.source)).toEqual(['focus-drift']);
      watching.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the filing rule out when capture is off', () => {
    const config = loadAgentConfig(join(vault, 'agent'));
    expect(buildSystemPrompt(config, { capture: false })).not.toContain('Filing (the note action)');
  });

  it('files without asking where, and never quotes the user saying what they only chose', () => {
    const config = loadAgentConfig(join(vault, 'agent'));
    const prompt = buildSystemPrompt(config, { capture: true });
    expect(prompt).toContain('never ask the user where\n  something should go');
    expect(prompt).toContain("Never put words in the user's mouth");
    expect(prompt).toContain('Make a NEW note with the note action, not your write tool');
    // Without a conventions file the engine gets defaults and can draft one; with one, it follows it.
    expect(prompt).toContain('The vault has no conventions file');
    expect(prompt).toContain('{"type":"write_conventions"}');
    const withFile = buildSystemPrompt(config, { capture: true, conventions: 'CLAUDE.md' });
    expect(withFile).toContain('The vault\'s conventions are in "CLAUDE.md" at its root');
    expect(withFile).not.toContain('The vault has no conventions file');
    expect(buildGraduationSystemPrompt('AGENTS.md')).toContain('conventions in "AGENTS.md"');
    expect(buildGraduationSystemPrompt(null)).toContain('no conventions file');
    // The quoting rule is about memory and config too, so it stays when capture is off.
    expect(buildSystemPrompt(config, { capture: false })).toContain("Never put words in the user's mouth");
  });

  it('/graduate runs a note pass in a read-only engine and reports it', async () => {
    const file = join(vault, 'Inbox', 'Kanimozhi.md');
    mkdirSync(join(vault, 'Inbox'), { recursive: true });
    writeFileSync(file, '---\ntags:\n  - people\n---\n# Kanimozhi\n');
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    utimesSync(file, old, old);
    reply = (p) => p.includes('<<<note')
      ? '<actions>[{"type":"ask_note","file":"Inbox/Kanimozhi.md","question":"How do you know Kanimozhi?"}]</actions>'
      : 'Hello there.';
    const ack = await agent.handleUserMessage('/graduate');
    expect(ack.text).toContain('Working through up to 5');
    await vi.waitFor(() => expect(delivered.map(d => d.text)).toContain('Note pass done: left 1 question in notes.'));
    expect(readOnlyEngines).toHaveLength(1);
    expect(engines).toHaveLength(0);
    const pass = delivered.find(d => d.source === 'note-pass')!;
    expect(pass.speak).toBe(false);
    expect(pass.changes).toEqual([{ kind: 'asked', path: 'Inbox/Kanimozhi.md' }]);
    expect(readFileSync(file, 'utf-8')).toContain('> How do you know Kanimozhi?');
  });

  it('the startup greeting mentions what the note pass did, once', async () => {
    // Midday, so the greeting is not skipped for quiet hours (23:00-08:00).
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'], now: noon });
    onTestFinished(() => { vi.useRealTimers(); });
    agent.stop();
    await store.setSessionState('graduation', JSON.stringify({ asked: {}, report: { moved: ['Maria B'], asked: [], trashed: [] } }));
    await store.setSessionState('last_greeting', '1'); // greeted long ago: not the first run
    const greeter = new Agent(vault, store, (sys) => {
      const e = new FakeEngine(sys, () => 'Morning. Maria B moved to your notes.');
      engines.push(e);
      return e;
    }, { ...SETTINGS, greetOnOpen: true }, (m) => delivered.push(m));
    await greeter.start();
    await vi.waitFor(() => expect(delivered.map(d => d.source)).toContain('startup-briefing'));
    expect(engines.at(-1)!.prompts[0]).toContain('- Moved to notes: Maria B');
    await vi.waitFor(async () => expect(JSON.parse((await store.getSessionState('graduation'))!).report.moved).toEqual([]));
    greeter.stop();
  });

  it('the first start welcomes the user instead of catching up a check-in', async () => {
    const afternoon = new Date();
    afternoon.setHours(15, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'], now: afternoon });
    onTestFinished(() => { vi.useRealTimers(); });
    agent.stop();
    const fresh = new Store();
    const times = { morning: '08:00', midday: '12:00', evening: '18:00' };
    const start = (into: AgentMessage[]) => new Agent(vault, fresh, (sys) => {
      const e = new FakeEngine(sys, () => 'Hi, I am Cortana. Want me to make you a board?');
      engines.push(e);
      return e;
    }, { ...SETTINGS, checkpointTimes: times, greetOnOpen: true }, (m) => into.push(m));

    const first: AgentMessage[] = [];
    const a = start(first);
    await a.start();
    await vi.waitFor(() => expect(first.map(d => d.source)).toEqual(['welcome']));
    expect(engines.at(-1)!.prompts[0]).toContain('just installed');
    a.stop();

    // Opening again the same afternoon: the midday check was marked done, not caught up.
    const second: AgentMessage[] = [];
    const b = start(second);
    await b.start();
    await new Promise(r => setTimeout(r, 50));
    expect(second.map(d => d.source)).not.toContain('checkpoint:midday');
    expect(second.map(d => d.source)).not.toContain('welcome');
    b.stop();
  });

  it('creates starter agent files on first start', () => {
    for (const f of ['soul.md', 'identity.md', 'user.md', 'goals.md', 'memory.md']) {
      expect(existsSync(join(vault, 'agent', f))).toBe(true);
    }
  });

  it('streams a reply without the actions block and runs the actions', async () => {
    reply = () => 'On it, moving Write intro to Doing.<actions>[{"type":"move_task","task":"Write intro","from":"To Do","to":"Doing"}]</actions>';
    let shown = '';
    const statuses: string[] = [];
    const out = await agent.handleUserMessage('start the intro', { spoken: true, onText: t => { shown += t; }, onStatus: s => statuses.push(s) });

    expect(shown).toBe('On it, moving Write intro to Doing.');
    expect(out.text).toBe('On it, moving Write intro to Doing.');
    expect(out.actions).toHaveLength(1);
    expect(statuses).toEqual(['Reading a note']);
    const board = readFileSync(join(vault, 'Kanban.md'), 'utf-8');
    expect(board.indexOf('Write intro')).toBeGreaterThan(board.indexOf('## Doing'));
  });

  it('starts a fresh conversation with cue rules when the voice changes', async () => {
    await agent.handleUserMessage('hi');
    expect(engines.at(-1)!.systemPrompt).not.toContain('# Voice cues');
    agent.setSpeechStyle({ cues: true });
    await agent.handleUserMessage('hi again');
    expect(engines).toHaveLength(2);
    expect(engines[1].systemPrompt).toContain('# Voice cues');
    agent.setSpeechStyle({ cues: true });
    await agent.handleUserMessage('and again');
    expect(engines).toHaveLength(2);
  });

  it('starts a fresh conversation under the new name when the user renames it', async () => {
    await agent.handleUserMessage('hi');
    agent.updateSettings({ ...SETTINGS, name: 'Jarvis', userTitle: 'Sam' });
    await agent.handleUserMessage('hi again');
    expect(engines).toHaveLength(2);
    expect(engines[1].systemPrompt).toContain('You are Jarvis,');
    expect(engines[1].systemPrompt).toContain('Call the user "Sam".');
  });

  it('sends the live context and the user words, and the persona once', async () => {
    await agent.handleUserMessage('what now?', { spoken: true });
    const [engine] = engines;
    expect(engine.systemPrompt).toContain('You are Cortana');
    expect(engine.systemPrompt).toContain('Daily');
    expect(engine.prompts[0]).toContain('[Context]');
    expect(engine.prompts[0]).toContain('Write intro');
    expect(engine.prompts[0]).toContain('Columns: Backlog, To Do, Doing, Done (any of these is valid in an action)');
    expect(engine.prompts[0]).toContain('speech recognition');
    expect(engine.prompts[0].trim().endsWith('what now?')).toBe(true);
    await agent.handleUserMessage('and then?');
    expect(engines).toHaveLength(1); // same conversation
  });

  it('starts a new conversation when the personality files change', async () => {
    await agent.handleUserMessage('hi');
    const soul = join(vault, 'agent', 'soul.md');
    writeFileSync(soul, readFileSync(soul, 'utf-8') + '\n- New rule.\n');
    await agent.handleUserMessage('hi again');
    expect(engines).toHaveLength(2);
    expect(engines[0].closed).toBe(true);
    expect(engines[1].systemPrompt).toContain('New rule.');
  });

  it('adds failures to the reply, but not successes the engine already announced', async () => {
    reply = () => 'Pushed Gym to Friday, and moved Ghost.<actions>[{"type":"reschedule_task","task":"Gym","newDate":"2026-11-13"},{"type":"move_task","task":"Ghost","from":"To Do","to":"Doing"}]</actions>';
    let shown = '';
    await agent.handleUserMessage('do it', { onText: t => { shown += t; } });
    expect(shown).toBe('Pushed Gym to Friday, and moved Ghost.\nI couldn\'t find "Ghost" on the board, so nothing moved.');
  });

  it('describes actions when the engine says nothing else', async () => {
    reply = () => '<actions>[{"type":"add_task","text":"Call mom","column":"To Do"}]</actions>';
    let shown = '';
    await agent.handleUserMessage('add call mom', { onText: t => { shown += t; } });
    expect(shown).toBe('Added "Call mom" to To Do.');
  });

  it('saves a checked board repair from the engine, refuses a lossy one, and /undoboard reverts', async () => {
    const file = join(vault, 'Kanban.md');
    const before = readFileSync(file, 'utf-8');
    const lossy = before.replace('- [ ] Gym ^bbb222\n', '');
    reply = () => `Fixing it.<actions>${JSON.stringify([{ type: 'repair_board', content: lossy }])}</actions>`;
    let shown = '';
    await agent.handleUserMessage('fix the board', { onText: t => { shown += t; } });
    expect(shown).toMatch(/didn't save the board repair: the card "Gym" would be lost/);
    expect(readFileSync(file, 'utf-8')).toBe(before);

    const fixed = before.replace('- [ ] Gym ^bbb222', '- [ ] Gym ^bbb222\n- [ ] Stretch');
    reply = () => `Fixed.<actions>${JSON.stringify([{ type: 'repair_board', content: fixed }])}</actions>`;
    await agent.handleUserMessage('fix the board');
    expect(readFileSync(file, 'utf-8')).toMatch(/- \[ \] Stretch \^[a-f0-9]{6}/);

    expect((await agent.handleUserMessage('/undoboard')).text).toMatch(/back to how it was/);
    expect(readFileSync(file, 'utf-8')).toBe(before);
    expect((await agent.handleUserMessage('/undoboard')).text).toMatch(/no board repair or sort to undo/);
  });

  it('handles every command in the / menu itself, never passing it to the engine', async () => {
    for (const c of COMMANDS) {
      await agent.handleUserMessage(c.name);
      if (c.name === '/clearboard') await agent.handleUserMessage('no');
    }
    expect(engines.flatMap(e => e.prompts).filter(p => COMMANDS.some(c => p.includes(c.name)))).toEqual([]);
  });

  it('handles /pause and /resume without the engine', async () => {
    const out = await agent.handleUserMessage('/pause');
    expect(out.text).toMatch(/Paused/);
    expect(engines).toHaveLength(0);
    expect(await store.getSessionState('agent_paused')).toBe('1');
    await agent.handleUserMessage('/resume');
    expect(await store.getSessionState('agent_paused')).toBeNull();
  });

  it('reports an engine failure as an error, not a reply', async () => {
    agent.setEngineFactory((sys) => {
      const e = new FakeEngine(sys, () => '');
      e.turn = async () => ({ interrupted: false, error: 'not signed in' });
      return e;
    });
    const out = await agent.handleUserMessage('hello');
    expect(out.error).toBe('not signed in');
    expect(out.text).toBe('');
  });

  it('asks for an estimate when a card enters Doing, and starts a focus session from the answer', async () => {
    // Midday, so the board poll is not skipped for quiet hours (23:00-08:00).
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: noon });
    try {
      const file = join(vault, 'Kanban.md');
      writeFileSync(file, BOARD.replace('## Doing\n', '## Doing\n- [ ] Write intro ^aaa111\n').replace('- [ ] Write intro ^aaa111\n- [ ] Gym', '- [ ] Gym'));
      await agent.pollKanban();
      expect(delivered.map(d => d.source)).toContain('task-start');
      const out = await agent.handleUserMessage('about an hour');
      expect(out.text).toMatch(/check in at/);
      expect(await store.getActiveSessions()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('the Doing column poll', () => {
    const file = () => join(vault, 'Kanban.md');
    const doing = (...cards: string[]) => ['## Backlog', '', '## To Do', '', '## Doing', ...cards, '', '## Done', ''].join('\n');
    beforeEach(() => {
      const noon = new Date();
      noon.setHours(12, 0, 0, 0);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: noon });
    });
    afterEach(() => vi.useRealTimers());

    it('sends one message when several cards enter Doing at once, even past the WIP limit', async () => {
      writeFileSync(file(), doing('- [ ] Portfolio'));
      await agent.pollKanban();
      await agent.handleUserMessage('about an hour');
      delivered.length = 0;
      writeFileSync(file(), doing('- [ ] Portfolio', '- [ ] Edit video A', '- [ ] Edit video B'));
      await agent.pollKanban();
      expect(delivered).toHaveLength(1);
      expect(delivered[0].text).toMatch(/You're on Portfolio.*Starting "Edit video A" and "Edit video B"\. How long for "Edit video A"\?/);
    });

    it('keeps the session when a card is renamed in Doing, and closes it when the card lands in Done', async () => {
      writeFileSync(file(), doing('- [ ] Figure out portfolio updates'));
      await agent.pollKanban();
      await agent.handleUserMessage('about an hour');
      writeFileSync(file(), doing('- [ ] Figure out portfolio updates for Wholeseat Guardian'));
      await agent.pollKanban();
      expect((await store.getActiveSessions())[0].rawTaskLine).toBe('Figure out portfolio updates for Wholeseat Guardian');
      writeFileSync(file(), doing().replace('## Done\n', '## Done\n- [x] Figure out portfolio updates for Wholeseat Guardian\n'));
      await agent.pollKanban();
      expect(await store.getActiveSessions()).toHaveLength(0);
    });

    it('closes a session whose card left Doing without the poll seeing it', async () => {
      writeFileSync(file(), doing('- [ ] Portfolio'));
      await agent.pollKanban();
      await agent.handleUserMessage('about an hour');
      await store.updateFocusSession((await store.getActiveSessions())[0].id, { rawTaskLine: 'Old name' });
      await agent.pollKanban();
      expect(await store.getActiveSessions()).toHaveLength(0);
    });
  });

  describe('while waiting on an estimate', () => {
    beforeEach(async () => {
      const noon = new Date();
      noon.setHours(12, 0, 0, 0);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: noon });
      const file = join(vault, 'Kanban.md');
      writeFileSync(file, BOARD.replace('## Doing\n', '## Doing\n- [ ] Write intro ^aaa111\n').replace('- [ ] Write intro ^aaa111\n- [ ] Gym', '- [ ] Gym'));
      await agent.pollKanban();
    });
    afterEach(() => vi.useRealTimers());

    it('sends an unrelated message to the engine, which is told the estimate is still open', async () => {
      reply = () => 'Added it.';
      const out = await agent.handleUserMessage("I'm also training a voice model called Tiny Tamil, put it on the board");
      expect(out.text).toBe('Added it.');
      expect(engines[0].prompts.at(-1)).toContain('# Waiting on an estimate');
      expect(engines[0].prompts.at(-1)).toContain('"Write intro"');
    });

    it('starts the session from a long message with an estimate and still lets the engine reply', async () => {
      reply = () => 'On it.';
      const out = await agent.handleUserMessage('About two hours I think, and also add Tiny Tamil to the board please, thanks');
      expect(out.text).toBe('On it.');
      expect(await store.getActiveSessions()).toHaveLength(1);
      expect(engines[0].prompts.at(-1)).not.toContain('# Waiting on an estimate');
    });

    it('takes a bare number as the estimate', async () => {
      const out = await agent.handleUserMessage('gimme 30');
      expect(out.text).toMatch(/check in at/);
      expect((await store.getActiveSessions())[0].estimatedMinutes).toBe(30);
    });

    it('starts the timer when the engine understands an estimate the parser missed', async () => {
      reply = () => 'Thirty it is.<actions>[{"type":"set_estimate","minutes":30}]</actions>';
      const out = await agent.handleUserMessage('give me till the end of this episode, roughly thirty');
      expect(out.text).toBe('Thirty it is.');
      const [s] = await store.getActiveSessions();
      expect(s.estimatedMinutes).toBe(30);
      expect(s.taskText).toBe('Write intro');
      expect(engines[0].prompts.at(-1)).toContain('emit set_estimate');
    });

    it('lets the engine correct a running timer', async () => {
      await agent.handleUserMessage('about an hour');
      reply = () => 'Changed.<actions>[{"type":"set_estimate","minutes":30,"task":"Write intro"}]</actions>';
      await agent.handleUserMessage('actually that will only take me half the time I said before');
      const [s] = await store.getActiveSessions();
      expect(s.estimatedMinutes).toBe(30);
      expect(new Date(s.deadlineAt).getTime() - new Date(s.startedAt).getTime()).toBe(30 * 60 * 1000);
    });

    it('nudges once locally when the user is not sure', async () => {
      const out = await agent.handleUserMessage('not sure');
      expect(out.text).toMatch(/Rough guess/);
      expect(engines.flatMap(e => e.prompts)).toHaveLength(0);
    });
  });
});

describe('executeVaultActions', () => {
  let vault: string;
  let store: Store;
  beforeEach(async () => {
    vault = makeVault();
    setVaultPath(vault);
    setLayout({});
    store = new Store();
    const agent = new Agent(vault, store, () => new FakeEngine('', () => ''), SETTINGS, () => undefined);
    await agent.start(); // creates the agent files
    agent.stop();
  });

  it('sorts a column by priority, says the new top, and /undoboard reverts', async () => {
    const file = join(vault, 'Kanban.md');
    const board = ['## Backlog', '- [ ] Tidy desk ^ccc333', '- [ ] File taxes @{2020-01-01} ^ddd444', '', '## To Do', '- [ ] Write intro ^aaa111', '', '## Done', ''].join('\n');
    writeFileSync(file, board, 'utf-8');
    const out = await executeVaultActions(vault, fsVaultOps(vault), store, [{ type: 'sort_column', column: 'Backlog' }]);
    expect(out).toEqual([{ text: 'Sorted Backlog by priority. Top: "File taxes", "Tidy desk". Say /undoboard to put it back.', ok: true, always: true }]);
    expect(readFileSync(file, 'utf-8')).toContain('## Backlog\n- [ ] File taxes @{2020-01-01} ^ddd444\n- [ ] Tidy desk ^ccc333');

    const again = await executeVaultActions(vault, fsVaultOps(vault), store, [{ type: 'sort_column', column: 'Backlog' }]);
    expect(again[0].text).toMatch(/already in priority order/);
    const nothing = await executeVaultActions(vault, fsVaultOps(vault), store, [{ type: 'sort_column', column: 'To Do' }, { type: 'sort_column', column: 'Nope' }]);
    expect(nothing.map(r => r.ok)).toEqual([false, false]);

    const agent = new Agent(vault, store, () => new FakeEngine('', () => ''), SETTINGS, () => undefined);
    expect((await agent.handleUserMessage('/undoboard')).text).toMatch(/back to how it was/);
    expect(readFileSync(file, 'utf-8')).toBe(board);
  });

  it('removes a card after a yes, keeps Daily cards, and /undoboard puts it back', async () => {
    const file = join(vault, 'Kanban.md');
    const board = ['## Daily', '- [ ] Gym ^h1', '', '## Backlog', '- [ ] Old idea @{2020-01-01} ^ccc333', '- [ ] Keep me ^ddd444', '', '## Done', ''].join('\n');
    writeFileSync(file, board, 'utf-8');
    const out = await executeVaultActions(vault, fsVaultOps(vault), store, [
      { type: 'remove_task', task: 'Old idea' },
      { type: 'remove_task', task: 'Gym' },
      { type: 'remove_task', task: 'Nope' },
    ]);
    expect(out.map(r => r.ok)).toEqual([false, false]);
    expect(out[0].text).toMatch(/Daily card/);
    expect(readFileSync(file, 'utf-8')).toBe(board.replace('- [ ] Old idea @{2020-01-01} ^ccc333\n', ''));
  });

  it('reschedules a card by title and confirms', async () => {
    const out = await executeVaultActions(vault, fsVaultOps(vault), store, [{ type: 'reschedule_task', task: 'Gym', newDate: '2026-11-12' }]);
    expect(out).toEqual([{ text: 'Moved "Gym" to 2026-11-12.', ok: true }]);
    expect(readFileSync(join(vault, 'Kanban.md'), 'utf-8')).toContain('Gym @{2026-11-12}');
  });

  it('edits a card by title and reports a card it cannot find', async () => {
    const changes: string[] = [];
    const out = await executeVaultActions(vault, fsVaultOps(vault), store, [
      { type: 'edit_task', task: 'Write intro', text: 'Write the intro' },
      { type: 'edit_task', task: 'Nope', text: 'Yes' },
    ], c => changes.push(`${c.kind} ${c.path}`));
    expect(readFileSync(join(vault, 'Kanban.md'), 'utf-8')).toContain('- [ ] Write the intro ^aaa111');
    expect(changes).toEqual(['updated Kanban.md']);
    expect(out).toEqual([{ text: 'I couldn\'t find "Nope" on the board, so nothing changed.', ok: false }]);
  });

  it('says so when a card is not on the board', async () => {
    const out = await executeVaultActions(vault, fsVaultOps(vault), store, [{ type: 'complete_task', task: 'Nope', from: 'To Do' }]);
    expect(out[0].ok).toBe(false);
    expect(out[0].text).toMatch(/couldn't find "Nope"/);
  });

  it('ticks a Daily card for complete_task and refuses to move one out of Daily', async () => {
    writeFileSync(join(vault, 'Kanban.md'), ['## To Do', '', '## Daily', '- [ ] Read ^d1', '- [x] Gym ^d2', '', '## Done', ''].join('\n'));
    const out = await executeVaultActions(vault, fsVaultOps(vault), store, [
      { type: 'complete_task', task: 'Read', from: 'Daily' },
      { type: 'complete_task', task: 'Gym', from: 'Daily' },
      { type: 'move_task', task: 'Gym', from: 'Daily', to: 'Doing' },
    ]);
    expect(out).toEqual([{ text: '"Gym" is a Daily card, so it stays in Daily. Ticking it marks it done for today.', ok: false }]);
    expect(readFileSync(join(vault, 'Kanban.md'), 'utf-8')).toContain('## Daily\n- [x] Read ^d1\n- [x] Gym ^d2\n');
  });

  it('records memory without asking', async () => {
    await executeVaultActions(vault, fsVaultOps(vault), store, [{ type: 'update_memory', observation: 'Prefers mornings' }]);
    expect(loadAgentConfig(join(vault, 'agent')).memory[0]).toMatch(/Prefers mornings/);
  });

  it('gates config edits: propose stages, apply writes, discard drops', async () => {
    await executeVaultActions(vault, fsVaultOps(vault), store, [{
      type: 'propose_config_edit', file: 'identity.md', section: 'What I never do',
      operation: 'append_bullet', content: 'Never say synergy.', rationale: 'User asked.',
    }]);
    expect(readFileSync(join(vault, 'agent', 'identity.md'), 'utf-8')).not.toContain('synergy');
    expect(await getPendingConfigEdit(store)).not.toBeNull();

    const out = await executeVaultActions(vault, fsVaultOps(vault), store, [{ type: 'apply_config_edit' }]);
    expect(out).toEqual([{ text: 'Done. identity.md updated.', ok: true }]);
    expect(readFileSync(join(vault, 'agent', 'identity.md'), 'utf-8')).toContain('Never say synergy.');
    expect(await store.getSessionState(PENDING_EDIT_KEY)).toBeNull();
  });

  it('expires a stale proposal', async () => {
    await store.setSessionState(PENDING_EDIT_KEY, JSON.stringify({
      edit: { file: 'goals.md', section: 'This year', operation: 'append_bullet', content: 'x' },
      rationale: 'r', proposedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    }));
    expect(await getPendingConfigEdit(store)).toBeNull();
  });

  it('refuses to stage an edit to memory.md (ungated)', async () => {
    await executeVaultActions(vault, fsVaultOps(vault), store, [{
      type: 'propose_config_edit', file: 'memory.md', section: 'Entries',
      operation: 'append_bullet', content: 'x', rationale: 'r',
    }]);
    expect(await getPendingConfigEdit(store)).toBeNull();
  });
});

describe('Store', () => {
  it('persists after each change and round-trips', async () => {
    let saved: unknown = null;
    const store = new Store(null, (d) => { saved = d; });
    await store.setSessionState('a', '1');
    const id = await store.createFocusSession({
      taskText: 't', rawTaskLine: '- [ ] t', estimatedMinutes: 30, estimateSource: 'user',
      startedAt: new Date().toISOString(), deadlineAt: new Date().toISOString(),
    });
    await store.updateFocusSession(id, { status: 'completed', completedAt: new Date().toISOString() });
    const copy = new Store(saved as any);
    expect(await copy.getSessionState('a')).toBe('1');
    expect(await copy.getActiveSessions()).toHaveLength(0);
    expect(await copy.getCompletedSessions('2000-01-01')).toHaveLength(1);
  });

  it('counts outgoing messages since the last incoming one', async () => {
    const store = new Store();
    const msg = (direction: 'incoming' | 'outgoing') => store.storeMessage({
      id: Math.random().toString(), channel: 'text', direction, text: 'x', timestamp: new Date(), wasVoiceNote: false, replied: false,
    });
    await msg('outgoing'); await msg('incoming'); await msg('outgoing'); await msg('outgoing');
    expect(await store.getConsecutiveIgnoredPulses()).toBe(2);
    const recent = await store.getMessages(10);
    expect(recent[0].direction).toBe('outgoing');
    expect(recent[0].timestamp).toBeInstanceOf(Date);
  });

  it('computes a workout streak that tolerates no workout yet today', async () => {
    const store = new Store();
    const now = new Date('2026-11-10T12:00:00Z');
    await store.trackWorkout('2026-11-09');
    await store.trackWorkout('2026-11-08');
    expect(await store.getWorkoutStreak(now)).toBe(2);
  });
});

describe('buildSystemPrompt', () => {
  it('keeps the agent out of daily notes and documents the actions block', () => {
    setLayout({ dailyFolder: 'Journal/Days' });
    const prompt = buildSystemPrompt({
      soul: 'S', identity: 'I', user: 'U', goals: 'G', memory: ['[2026-11-10] newest', '[2026-11-01] older'],
      userMeta: {} as any,
    });
    expect(prompt).toContain('You are Cortana,');
    expect(prompt).not.toContain('Chief');
    expect(prompt).toContain('Call the user by their name if "About the user" gives one');
    expect(prompt).toContain('NEVER read, search, open or write anything under "Journal/Days/"');
    expect(prompt).toContain('<actions>');
    expect(prompt.indexOf('newest')).toBeLessThan(prompt.indexOf('older'));
    setLayout({});
  });

  it('uses the name and title the user chose', () => {
    const config = { soul: 'S', identity: 'I', user: 'U', goals: 'G', memory: [], userMeta: {} as any };
    const prompt = buildSystemPrompt(config, { name: ' Jarvis ', userTitle: 'Sam' });
    expect(prompt).toContain('You are Jarvis,');
    expect(prompt).toContain('Call the user "Sam".');
    expect(buildSystemPrompt(config, { name: '  ' })).toContain('You are Cortana,');
  });
});

describe('matchCommands', () => {
  it('suggests commands only while the input is a lone /word', () => {
    expect(matchCommands('/').map(c => c.name)).toEqual(COMMANDS.map(c => c.name));
    expect(matchCommands('/cl').map(c => c.name)).toEqual(['/clear', '/clearboard']);
    expect(matchCommands('/board').map(c => c.name)).toEqual(['/clearboard', '/undoboard']);
    expect(matchCommands('/PA').map(c => c.name)).toEqual(['/pause']);
    expect(matchCommands('/pause')).toEqual([]);
    expect(matchCommands('/zzz')).toEqual([]);
    expect(matchCommands('hi /pa')).toEqual([]);
    expect(matchCommands('/pause now')).toEqual([]);
  });
});

describe('Daily reset', () => {
  it('unticks Daily cards once a new day starts at 4am, and tells the engine what was missed', async () => {
    const vault = makeVault();
    setVaultPath(vault);
    setLayout({});
    writeFileSync(join(vault, 'Kanban.md'), ['## Daily', '- [x] Read ^d1', '- [ ] Gym ^d2', '', '## Done', ''].join('\n'));
    const store = new Store();
    const engines: FakeEngine[] = [];
    const agent = new Agent(vault, store, (sys) => { const e = new FakeEngine(sys, () => 'Ok.'); engines.push(e); return e; }, SETTINGS, () => undefined);
    await agent.start();
    onTestFinished(() => agent.stop());
    const board = () => readFileSync(join(vault, 'Kanban.md'), 'utf-8');

    // First run only records the day: today's ticks stand.
    await agent.resetDailyIfNewDay(new Date(2026, 10, 20, 22, 0));
    expect(board()).toContain('- [x] Read ^d1');
    // Past midnight but before 4am is still the same day.
    await agent.resetDailyIfNewDay(new Date(2026, 10, 21, 1, 30));
    expect(board()).toContain('- [x] Read ^d1');
    await agent.resetDailyIfNewDay(new Date(2026, 10, 21, 7, 0));
    expect(board()).toContain('- [ ] Read ^d1');
    expect(JSON.parse((await store.getSessionState('daily_missed'))!)).toEqual({ date: '2026-11-20', missed: ['Gym'] });

    await store.setSessionState('daily_missed', JSON.stringify({ date: localDateOf(-1), missed: ['Gym'] }));
    await store.setSessionState('daily_reset', localDateOf(0));
    await agent.handleUserMessage('hi');
    const prompt = engines.flatMap(e => e.prompts).join('\n');
    expect(prompt).toContain('- Daily habits: done today: none; still open: Read, Gym; missed yesterday: Gym');
  });
  it('reminds once before a timed card, fills an empty To Do once a day, and builds the weekly extras', async () => {
    const vault = makeVault();
    setVaultPath(vault);
    setLayout({});
    const file = join(vault, 'Kanban.md');
    const noon = new Date(2026, 11, 9, 12, 0);
    const board = ['## Backlog', '- [ ] Tidy desk ^ccc333', '- [ ] Call the bank @{2026-12-09} @@{12:10} ^ddd444', '', '## To Do', '', '## Doing', '', '## Done', ''].join('\n');
    writeFileSync(file, board);
    const store = new Store();
    const delivered: AgentMessage[] = [];
    const settings = { ...SETTINGS, timedReminders: true, fillToDo: true, weeklyReview: true };
    const agent = new Agent(vault, store, (sys) => new FakeEngine(sys, () => 'Ok.'), settings, (m) => delivered.push(m));
    await agent.start();
    onTestFinished(() => agent.stop());
    delivered.length = 0;

    await agent.remindTimedCards(noon);
    await agent.remindTimedCards(new Date(2026, 11, 9, 12, 2));
    expect(delivered.map(m => m.text)).toEqual(['"Call the bank" is at 12:10, in 10 minutes.']);

    await agent.fillToDo(noon);
    await agent.fillToDo(noon);
    expect(readFileSync(file, 'utf-8')).toContain('## To Do\n\n- [ ] Call the bank @{2026-12-09} @@{12:10} ^ddd444\n## Doing');
    expect(delivered).toHaveLength(2);
    expect(delivered[1].text).toMatch(/^To Do was empty, so I moved "Call the bank" up from Backlog/);
    expect(readFileSync(join(vault, 'agent', 'log.md'), 'utf-8')).toContain('move | Call the bank: Backlog to To Do');

    // The weekly Backlog review: once a week, in a morning with nothing overdue.
    writeFileSync(file, ['## Backlog', '- [ ] Tidy desk ^ccc333', '', '## To Do', '- [ ] Write intro ^aaa111', '', '## Done', ''].join('\n'));
    expect(await agent.weeklyExtras('morning_checkpoint', noon)).toEqual({}); // nothing has sat long enough yet
    const snap = store.snapshot();
    snap.taskFirstSeen['ccc333:Backlog'] = '2026-01-01';
    const store2 = new Store(snap);
    const agent2 = new Agent(vault, store2, (sys) => new FakeEngine(sys, () => 'Ok.'), settings, () => undefined);
    const extras = await agent2.weeklyExtras('morning_checkpoint', noon);
    expect(extras.backlogReview?.map(c => c.text)).toEqual(['Tidy desk']);
    expect(await agent2.weeklyExtras('morning_checkpoint', noon)).toEqual({});
    expect(await agent2.weeklyExtras('evening_checkpoint', noon)).toEqual({}); // a Wednesday
    expect((await agent2.weeklyExtras('evening_checkpoint', new Date(2026, 11, 13, 20, 0))).weekly?.finished).toEqual([]);
  });

  it('sorts the Backlog once a day when the setting is on, says so, and logs it', async () => {
    const vault = makeVault();
    setVaultPath(vault);
    setLayout({});
    const file = join(vault, 'Kanban.md');
    const board = ['## Backlog', '- [ ] Tidy desk ^ccc333', '- [ ] File taxes @{2020-01-01} ^ddd444', '', '## Done', ''].join('\n');
    writeFileSync(file, board);
    const store = new Store();
    const delivered: AgentMessage[] = [];
    const agent = new Agent(vault, store, (sys) => new FakeEngine(sys, () => 'Ok.'), { ...SETTINGS, sortBacklog: true }, (m) => delivered.push(m));
    await agent.start();
    onTestFinished(() => agent.stop());
    delivered.length = 0;
    writeFileSync(file, board);
    await store.setSessionState('daily_reset', '2026-11-19');

    await agent.resetDailyIfNewDay(new Date(2026, 10, 20, 9, 0));
    expect(readFileSync(file, 'utf-8')).toContain('## Backlog\n- [ ] File taxes @{2020-01-01} ^ddd444\n- [ ] Tidy desk ^ccc333');
    expect(delivered).toEqual([{ text: 'I put your Backlog in priority order. Top: "File taxes", "Tidy desk". Say /undoboard to put it back.', source: 'backlog-sort', speak: false }]);
    expect(readFileSync(join(vault, 'agent', 'log.md'), 'utf-8')).toContain('## [2026-11-20] sort | Backlog by priority');

    // Same day, and a day with nothing to move: no second message.
    await agent.resetDailyIfNewDay(new Date(2026, 10, 20, 15, 0));
    await agent.resetDailyIfNewDay(new Date(2026, 10, 21, 9, 0));
    expect(delivered).toHaveLength(1);
    expect((await agent.handleUserMessage('/undoboard')).text).toMatch(/back to how it was/);
    expect(readFileSync(file, 'utf-8')).toBe(board);
  });
});

/** The Daily day (it turns at 4am), offset by whole days. */
function localDateOf(offsetDays: number): string {
  const d = new Date(Date.now() - 4 * 3600 * 1000);
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
