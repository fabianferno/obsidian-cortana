import { describe, it, expect } from 'vitest';
import { buildWeeklyReview, dueReminders, recordDailyHistory, staleBacklog, weekStart } from '../src/checkins/review.js';
import { goalLines, matchesGoal, scorePriority } from '../src/brain/priority.js';
import { parseInboxKanban } from '../src/vault/parser.js';
import { Store } from '../src/store/store.js';
import type { Task, VaultStateContext } from '../src/config/types.js';

const iso = (d: Date) => d.toISOString().split('T')[0];
const local = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysAgo = (n: number, from: Date) => new Date(from.getTime() - n * 86400000);

describe('goals', () => {
  const goals = '# Goals\n\n## This quarter\n- Launch Cortana in the directory\n- [ ] Run a marathon\n- [x] Learn Russian\n- \n\n## Anti-goals\n- Consulting gigs\n';

  it('reads plain and checkbox bullets, skipping ticked ones and Anti-goals', () => {
    expect(goalLines(goals)).toEqual(['Launch Cortana in the directory', 'Run a marathon']);
  });

  it('matches a card to a goal on a real keyword, not on filler words', () => {
    expect(matchesGoal('Record the Cortana demo GIF', 'Launch Cortana in the directory')).toBe(true);
    expect(matchesGoal('Fix this with more time', 'Finish this quarter with more revenue')).toBe(false);
  });

  it('does not score a Backlog card for sitting there', () => {
    const vault = { doingTasks: [] } as unknown as VaultStateContext;
    const card = (column: string): Task => ({ text: 'Tidy desk', completed: false, column, wikilinks: [], urls: [], daysInCurrentColumn: 40 });
    expect(scorePriority(card('Backlog'), '', vault).score).toBe(0);
    expect(scorePriority(card('To Do'), '', vault).score).toBe(15);
  });
});

describe('weekly review', () => {
  it('weekStart is the Monday of the week', () => {
    expect(weekStart(new Date(2026, 11, 9, 10))).toBe('2026-12-07'); // a Wednesday
    expect(weekStart(new Date(2026, 11, 13, 23))).toBe('2026-12-07'); // Sunday
    expect(weekStart(new Date(2026, 11, 14, 0, 5))).toBe('2026-12-14'); // Monday
  });

  it('collects what finished, focus time, missed habits and goals with no card', async () => {
    const now = new Date(2026, 11, 13, 20, 0);
    const store = new Store();
    const board = parseInboxKanban([
      '## Backlog', '- [ ] Record the Cortana demo ^b1',
      '## Done', '- [x] Write intro ^d1', '- [x] Old thing ^d2', '- [x] Marathon signup ^d3', '',
    ].join('\n'));
    await store.trackTaskFirstSeen('d1', 'Done', iso(daysAgo(2, now)));
    await store.trackTaskFirstSeen('d2', 'Done', iso(daysAgo(20, now)));
    await store.trackTaskFirstSeen('d3', 'Done', iso(daysAgo(1, now)));
    const id = await store.createFocusSession({ taskText: 'Write intro', rawTaskLine: 'Write intro ^d1', estimatedMinutes: 30, estimateSource: 'user', startedAt: daysAgo(2, now).toISOString(), deadlineAt: daysAgo(2, now).toISOString() });
    await store.updateFocusSession(id, { status: 'completed', actualMinutes: 55, completedAt: daysAgo(2, now).toISOString() });
    await recordDailyHistory(store, local(daysAgo(1, now)), ['Gym']);
    await recordDailyHistory(store, local(daysAgo(2, now)), ['Gym', 'Read']);
    await recordDailyHistory(store, local(daysAgo(3, now)), []);
    await recordDailyHistory(store, local(daysAgo(12, now)), ['Read']);

    const goals = '## This quarter\n- Launch Cortana\n- Run a marathon\n- Learn to sail\n';
    expect(await buildWeeklyReview(board, store, goals, now)).toEqual({
      finished: ['Write intro', 'Marathon signup'],
      sessions: [{ task: 'Write intro', estimated: 30, actual: 55 }],
      habitsMissed: [{ habit: 'Gym', days: 2 }, { habit: 'Read', days: 1 }],
      habitDays: 3,
      goalsWithoutCards: ['Learn to sail'],
    });
  });

  it('staleBacklog picks the three oldest cards of two weeks or more', () => {
    const card = (text: string, days: number): Task => ({ text, completed: false, column: 'Backlog', wikilinks: [], urls: [], daysInCurrentColumn: days });
    expect(staleBacklog([card('a', 3), card('b', 20), card('c', 90), card('d', 14), card('e', 40)]))
      .toEqual([{ text: 'c', days: 90 }, { text: 'e', days: 40 }, { text: 'b', days: 20 }]);
    expect(staleBacklog([card('a', 13)])).toEqual([]);
  });
});

describe('dueReminders', () => {
  const now = new Date(2026, 11, 9, 13, 50);
  const board = parseInboxKanban([
    '## Daily', '- [ ] Stretch @@{14:00} ^h1', '- [x] Vitamins @@{13:55} ^h2',
    '## Backlog', '- [ ] Call the bank @{2026-12-09} @@{14:00} ^c1', '- [ ] Tomorrow call @{2026-12-10} @@{13:55} ^c2', '- [ ] No date @@{13:55} ^c3',
    '## To Do', '- [ ] Later today @{2026-12-09} @@{16:00} ^c4', '- [ ] Already past @{2026-12-09} @@{13:00} ^c5', '- [ ] Right now @{2026-12-09} @@{13:50} ^c6',
    '## Done', '- [x] Finished @{2026-12-09} @@{13:55} ^c7', '',
  ].join('\n'));

  it('lists open cards due in the next 15 minutes, today only, plus timed Daily habits', () => {
    expect(dueReminders(board, now)).toEqual([
      { key: '2026-12-09:h1:14:00', text: '"Stretch" is at 14:00, in 10 minutes.' },
      { key: '2026-12-09:c1:14:00', text: '"Call the bank" is at 14:00, in 10 minutes.' },
      { key: '2026-12-09:c6:13:50', text: '"Right now" is now, at 13:50.' },
    ]);
  });
});
