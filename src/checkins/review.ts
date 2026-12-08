// checkins/review.ts - what the agent looks up on its own, beyond the daily check-ins:
// the weekly review, the weekly Backlog review, and reminders for cards with a time.
// Everything here only reads; the agent decides what to say and when.

import type { KanbanBoard, Task } from '../config/types.js';
import type { Store } from '../store/store.js';
import { goalLines, matchesGoal } from '../brain/priority.js';
import { isDailyColumn } from '../vault/writer.js';
import { localDate } from './scheduler.js';
import { asArray, asObject, parseJson } from '../utils/json.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Session state: the last two weeks of Daily resets, `[{ date, missed: [...] }]`. */
export const DAILY_HISTORY_KEY = 'daily_history';
/** A Backlog card this old is worth a decision. */
export const STALE_BACKLOG_DAYS = 14;
/** How long before a timed card the reminder goes out. */
export const REMIND_MINUTES = 15;

export interface WeeklyReview {
  /** Cards that reached Done in the last 7 days. */
  finished: string[];
  /** Focus sessions finished in the last 7 days. */
  sessions: { task: string; estimated: number; actual: number }[];
  /** Habits left unticked, and on how many of the recorded days. */
  habitsMissed: { habit: string; days: number }[];
  habitDays: number;
  /** Goals that no card on the board (or finished this week) matches. */
  goalsWithoutCards: string[];
}

/** The local date of the Monday that starts this week. */
export function weekStart(now: Date): string {
  const d = new Date(now);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return localDate(d);
}

export async function recordDailyHistory(store: Store, date: string, missed: string[]): Promise<void> {
  const history = readDailyHistory(await store.getSessionState(DAILY_HISTORY_KEY)).filter(h => h.date !== date);
  history.push({ date, missed });
  await store.setSessionState(DAILY_HISTORY_KEY, JSON.stringify(history.slice(-14)));
}

function readDailyHistory(raw: string | null): { date: string; missed: string[] }[] {
  return asArray(parseJson(raw ?? '[]')).flatMap(entry => {
    const o = asObject(entry);
    return typeof o.date === 'string'
      ? [{ date: o.date, missed: asArray(o.missed).filter((m): m is string => typeof m === 'string') }]
      : [];
  });
}

export async function buildWeeklyReview(board: KanbanBoard, store: Store, goals: string, now = new Date()): Promise<WeeklyReview> {
  const since = new Date(now.getTime() - 7 * DAY_MS);
  const sinceDate = since.toISOString().split('T')[0];

  const finished: string[] = [];
  for (const task of board.columns['Done'] || []) {
    const seen = task.id ? await store.getTaskFirstSeen(task.id, 'Done') : null;
    if (seen && seen >= sinceDate) finished.push(task.text);
  }

  const sessions = (await store.getCompletedSessions(since.toISOString()))
    .filter(s => s.actualMinutes != null)
    .map(s => ({ task: s.taskText, estimated: s.estimatedMinutes, actual: s.actualMinutes ?? 0 }));

  const days = readDailyHistory(await store.getSessionState(DAILY_HISTORY_KEY)).filter(h => h.date >= localDate(since));
  const counts = new Map<string, number>();
  for (const day of days) for (const habit of day.missed) counts.set(habit, (counts.get(habit) ?? 0) + 1);
  const habitsMissed = [...counts].map(([habit, n]) => ({ habit, days: n })).sort((a, b) => b.days - a.days);

  const cards = [
    ...Object.entries(board.columns).filter(([column]) => column !== 'Done' && column !== 'Archive').flatMap(([, tasks]) => tasks.map(t => t.text)),
    ...finished,
  ];
  const goalsWithoutCards = goalLines(goals).filter(goal => !cards.some(text => matchesGoal(text, goal)));

  return { finished, sessions, habitsMissed, habitDays: days.length, goalsWithoutCards };
}

/** The three Backlog cards that have sat there longest, if two weeks or more. */
export function staleBacklog(backlog: Task[]): { text: string; days: number }[] {
  return backlog
    .filter(t => !t.completed && (t.daysInCurrentColumn ?? 0) >= STALE_BACKLOG_DAYS)
    .sort((a, b) => (b.daysInCurrentColumn ?? 0) - (a.daysInCurrentColumn ?? 0))
    .slice(0, 3)
    .map(t => ({ text: t.text, days: t.daysInCurrentColumn ?? 0 }));
}

/**
 * Open cards whose time is within the next 15 minutes: dated today, or a Daily
 * habit with only a time. `key` identifies one reminder, so it goes out once.
 */
export function dueReminders(board: KanbanBoard, now: Date): { key: string; text: string }[] {
  const today = localDate(now);
  const out: { key: string; text: string }[] = [];
  for (const [column, tasks] of Object.entries(board.columns)) {
    if (column === 'Done' || column === 'Archive') continue;
    for (const t of tasks) {
      if (t.completed || !t.dueTime) continue;
      if (t.dueDate ? t.dueDate !== today : !isDailyColumn(column)) continue;
      const [h, m] = t.dueTime.split(':').map(Number);
      const due = new Date(now);
      due.setHours(h, m, 0, 0);
      const minutes = Math.ceil((due.getTime() - now.getTime()) / 60000);
      if (minutes < 0 || minutes > REMIND_MINUTES) continue;
      out.push({
        key: `${today}:${t.id ?? t.text}:${t.dueTime}`,
        text: minutes <= 1 ? `"${t.text}" is now, at ${t.dueTime}.` : `"${t.text}" is at ${t.dueTime}, in ${minutes} minutes.`,
      });
    }
  }
  return out;
}
