// brain/priority.ts

import type { Task, PriorityScore, VaultStateContext } from '../config/types.js';

export function scorePriority(
  task: Task,
  goalsContent: string,
  vaultState: VaultStateContext,
): PriorityScore {
  let score = 0;
  const reasons: string[] = [];

  // Due date proximity (30%)
  if (task.dueDate) {
    const daysUntil = diffDays(new Date(task.dueDate), new Date());
    if (daysUntil < 0) {
      score += 30;
      reasons.push(`Overdue by ${Math.abs(daysUntil)} days`);
    } else if (daysUntil <= 1) {
      score += 28;
      reasons.push('Due today/tomorrow');
    } else if (daysUntil <= 3) {
      score += 22;
      reasons.push(`Due in ${daysUntil} days`);
    } else if (daysUntil <= 7) {
      score += 15;
      reasons.push('Due this week');
    }
  }

  // Goal alignment (25%)
  const matchedGoal = findGoalAlignment(task.text, goalsContent);
  if (matchedGoal) {
    score += 25;
    reasons.push(`Aligns with goal: "${matchedGoal}"`);
  }

  // Staleness (15%). Not for Backlog: sitting there is normal, and the weekly
  // Backlog review asks about the oldest cards instead.
  const daysInColumn = task.column === 'Backlog' ? 0 : task.daysInCurrentColumn || 0;
  if (daysInColumn > 14) {
    score += 15;
    reasons.push(`Sitting for ${daysInColumn} days, decide or kill`);
  } else if (daysInColumn > 7) {
    score += 10;
    reasons.push(`In column for ${daysInColumn} days`);
  }

  // Context grouping (15%)
  const currentProject = getCurrentProject(vaultState.doingTasks);
  if (currentProject && taskBelongsToProject(task.text, currentProject)) {
    score += 15;
    const projectLabel = currentProject.split(/\s+/).filter(w => w.length > 3)[0] || currentProject;
    reasons.push(`Related to current focus: ${projectLabel}`);
  }

  // Revenue signal (10%)
  if (isRevenueTask(task.text)) {
    score += 10;
    reasons.push('Revenue/income related');
  }

  // Recency (5%)
  if (task.addedDate) {
    const daysSinceAdded = diffDays(new Date(), new Date(task.addedDate));
    if (daysSinceAdded <= 3) {
      score += 5;
      reasons.push('Recently added');
    }
  }

  return { task, score, reasons };
}

function diffDays(a: Date, b: Date): number {
  const msPerDay = 1000 * 60 * 60 * 24;
  return Math.floor((a.getTime() - b.getTime()) / msPerDay);
}

/**
 * The open goals in goals.md: every bullet ("- x" or "- [ ] x") outside the
 * Anti-goals section. Ticked goals ("- [x]") are finished and left out.
 */
export function goalLines(goalsContent: string): string[] {
  const goals: string[] = [];
  let skip = false;
  for (const line of goalsContent.split('\n')) {
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) { skip = /anti-?goals/i.test(heading[1]); continue; }
    const bullet = line.trim().match(/^[-*]\s+(?:\[([ xX])\]\s*)?(.+)$/);
    if (!bullet || skip || (bullet[1] && bullet[1] !== ' ')) continue;
    goals.push(bullet[2].trim());
  }
  return goals;
}

/** Words too common to tie a card to a goal. */
const COMMON = new Set(['this', 'that', 'with', 'from', 'have', 'more', 'into', 'your', 'each', 'every', 'than', 'then', 'them', 'they', 'will', 'what', 'when', 'week', 'weekly', 'month', 'year', 'quarter', 'done', 'make', 'some', 'about', 'just', 'over', 'less', 'least', 'most', 'before', 'after', 'time', 'times']);
const keywords = (s: string) => s.toLowerCase().split(/[\s.,;:!?()"']+/).filter(w => w.length > 3 && !COMMON.has(w));

/** True when the card and the goal share a keyword (either one containing the other). */
export function matchesGoal(taskText: string, goal: string): boolean {
  const taskWords = keywords(taskText);
  return keywords(goal).some(gw => taskWords.some(tw => tw.includes(gw) || gw.includes(tw)));
}

function findGoalAlignment(taskText: string, goalsContent: string): string | null {
  return goalLines(goalsContent).find(goal => matchesGoal(taskText, goal)) ?? null;
}

function getCurrentProject(doingTasks: Task[]): string | null {
  if (doingTasks.length === 0) return null;
  // Return the full text of the first doing task; matching done via word overlap
  return doingTasks[0].text;
}

function taskBelongsToProject(taskText: string, projectText: string): boolean {
  const projectWords = projectText.toLowerCase().split(/\s+/).filter(w => w.length > 3);
  const taskWords = taskText.toLowerCase().split(/\s+/).filter(w => w.length > 3);
  return projectWords.some(pw => taskWords.some(tw => tw.includes(pw) || pw.includes(tw)));
}

function isRevenueTask(text: string): boolean {
  return /revenue|invoice|client|contract|payment|consulting|freelance|bounty|prize/i.test(text);
}
