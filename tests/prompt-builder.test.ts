import { describe, expect, it } from 'vitest';
import { buildTurn } from '../src/brain/prompt-builder.js';
import type { AgentConfig, ContextData, VaultStateContext } from '../src/config/types.js';

const vault: VaultStateContext = {
  backlogCount: 0, backlogTasks: [], todoCount: 0, todoTasks: [], doingCount: 0, doingTasks: [],
  doneToday: [], overdueTasks: [], dueSoon: [], stuckTasks: [],
  currentStreak: { workout: 0 }, wipWarning: false, peopleNotes: [],
};

const location = { city: 'Chennai', country: 'IN', timezone: 'Asia/Kolkata', coordinates: { lat: 0, lng: 0 }, isTravelling: false };

const context = (v: VaultStateContext): ContextData => ({
  datetime: { now: '10:00', dayOfWeek: 'Saturday', timeOfDay: 'morning', isWeekend: true, daysUntilWeekend: 0 },
  calendar: null, health: null, location, vault: v,
});

const config = { soul: '', identity: '', user: '', goals: '', memory: [] } as unknown as AgentConfig;

describe('buildTurn board section', () => {
  it('lists columns when the board exists', () => {
    const text = buildTurn('reply', config, context(vault), []);
    expect(text).toContain('- To Do: 0 (empty)');
    expect(text).not.toContain('NO BOARD');
  });

  it('says the board is missing instead of empty when the file does not exist', () => {
    const text = buildTurn('reply', config, context({ ...vault, boardMissing: 'Kanban.md' }), []);
    expect(text).toContain('no board file at "Kanban.md"');
    expect(text).toContain('create_board');
    expect(text).not.toContain('- To Do: 0 (empty)');
  });
});

describe('buildTurn priority scores', () => {
  it('ranks Backlog cards with the rest and labels their column', () => {
    const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];
    const parked = { text: 'File taxes', completed: false, column: 'Backlog', dueDate: yesterday, wikilinks: [], urls: [] };
    const todo = { text: 'Tidy desk', completed: false, column: 'To Do', wikilinks: [], urls: [] };
    const text = buildTurn('reply', config, context({
      ...vault, backlogCount: 1, backlogTasks: [parked], todoCount: 1, todoTasks: [todo], overdueTasks: [parked],
    }), []);
    expect(text).toMatch(/1\. \[\d+pts\] File taxes \[Backlog\]/);
    expect(text).toContain('Tidy desk [To Do]');
    expect(text).toContain(`File taxes (due ${yesterday}, in Backlog)`);
  });
});

describe('buildTurn location', () => {
  it('adds coordinates when user.md has them, and leaves them out when it does not', () => {
    const withCoords = { ...context(vault), location: { ...location, coordinates: { lat: 13.08, lng: 80.27 } } };
    expect(buildTurn('reply', config, withCoords, [])).toContain('- Location: Chennai (13.08, 80.27)');
    expect(buildTurn('reply', config, context(vault), [])).toMatch(/- Location: Chennai\n/);
  });
});

describe('buildTurn second brain report', () => {
  it('tells the engine what the note pass did', () => {
    const text = buildTurn('morning_checkpoint', config, context(vault), [], {
      secondBrain: { moved: ['Maria B', 'Electra'], asked: 2, trashed: [], waiting: 110 },
    });
    expect(text).toContain('# Second brain');
    expect(text).toContain('- Moved to notes: Maria B, Electra');
    expect(text).toContain('- New questions left inside notes: 2');
    expect(text).toContain("- Notes waiting on the user's answer: 110");
  });
});

describe('buildTurn on screen section', () => {
  const workspace = {
    active: { path: 'Projects/Acme pitch.md', kind: 'note' as const, openForMin: 12, heading: 'Pricing', selection: 'Tiered at $9' },
    recent: [{ path: 'People/Ravi.md', minutes: 5 }],
    obsidianFocused: true,
  };

  it('shows the open note, selection and earlier notes on a reply', () => {
    const text = buildTurn('reply', config, context(vault), [], { userText: 'summarize this', workspace });
    expect(text).toContain('# On screen');
    expect(text).toContain('- Open: "Projects/Acme pitch.md" (12min, under "Pricing")');
    expect(text).toContain('"""\nTiered at $9\n"""');
    expect(text).toContain('- Earlier: "People/Ravi.md" (5min)');
    expect(text).not.toContain('in the background');
  });

  it('says when Obsidian is not in front', () => {
    const text = buildTurn('reply', config, context(vault), [], { workspace: { ...workspace, obsidianFocused: false } });
    expect(text).toContain('Obsidian is in the background');
  });

  it('leaves it out of check-ins and when there is nothing', () => {
    expect(buildTurn('pulse', config, context(vault), [], { workspace })).not.toContain('# On screen');
    expect(buildTurn('reply', config, context(vault), [], { workspace: null })).not.toContain('# On screen');
  });
});

describe('buildTurn weekly blocks', () => {
  it('adds the weekly review to the evening check-in and the Backlog review to the morning one', () => {
    const evening = buildTurn('evening_checkpoint', config, context(vault), [], {
      weekly: { finished: ['Write intro'], sessions: [{ task: 'Write intro', estimated: 30, actual: 55 }], habitsMissed: [{ habit: 'Gym', days: 2 }], habitDays: 5, goalsWithoutCards: ['Learn to sail'] },
    });
    expect(evening).toContain('# Weekly review');
    expect(evening).toContain('- Finished this week: Write intro');
    expect(evening).toContain('- Focus sessions (estimated -> actual): Write intro (30min -> 55min)');
    expect(evening).toContain('- Habits missed (of 5 recorded days): Gym 2');
    expect(evening).toContain('- Goals with no card on the board: Learn to sail');

    const morning = buildTurn('morning_checkpoint', config, context(vault), [], { backlogReview: [{ text: 'Tidy desk', days: 40 }] });
    expect(morning).toContain('# Backlog review (once a week)');
    expect(morning).toContain('- Tidy desk (40 days in Backlog)');
    expect(morning).toContain('today, a new date, or drop it?');
    expect(buildTurn('morning_checkpoint', config, context(vault), [])).not.toContain('# Backlog review');
  });
});
