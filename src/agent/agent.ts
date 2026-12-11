// agent/agent.ts - the agent itself, independent of Obsidian's UI.
//
// Owns the engine conversation, the scheduler, the kanban poll and the focus
// tracker. The plugin feeds it what the user says and shows/speaks what comes
// back: replies stream through ReplyHandlers, proactive messages (briefings,
// nudges) arrive through `deliver`.

import { conventionsFile } from '../vault/conventions.js';
import { createHash, randomUUID } from 'crypto';
import { asArray, asObject, parseJson } from '../utils/json.js';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { addChange, type NoteChange } from './changes.js';
import type { AgentConfig, CheckinType, ContextData, FocusSession, Task, VaultAction } from '../config/types.js';
import type { Store } from '../store/store.js';
import type { EngineSession } from '../engines/types.js';
import { loadAgentConfig } from '../config/loader.js';
import { appendAgentLog } from '../vault/agent-log.js';
import { agentDir, boardFile, getLayout } from '../config/paths.js';
import { ensureAgentFiles } from '../config/templates.js';
import { assembleContext } from '../context/provider.js';
import { toIanaZone } from '../context/datetime.js';
import { detectSignals } from '../brain/signals.js';
import { buildSystemPrompt, buildTurn, type SpeechStyle, type TurnOptions } from '../brain/prompt-builder.js';
import { ActionStreamFilter, describeActions, parseAgentReply } from '../brain/actions.js';
import { BOARD_BACKUP_KEY, executeVaultActions, getPendingConfigEdit, sortColumnByPriority, type ActionResult } from './execute-actions.js';
import { undoBoardRepair, type BoardBackup } from '../vault/repair.js';
import {
  arePulsesSuppressed, calculateNextPulse, cancelPulse, isPulseScheduled, localDate, missedCheckpoint,
  resumePulses, schedulePulse, startCheckpoints, suppressPulses,
  type CheckpointKind, type CheckpointTimes,
} from '../checkins/scheduler.js';
import type { WorkspaceSnapshot } from '../workspace/trail.js';
import { detectDrift, isOnTask } from '../focus/drift.js';
import { FocusTracker, extractCardId, locateRemovedCard } from '../focus/tracker.js';
import { checkGuard } from '../focus/guard.js';
import { scorePriority } from '../brain/priority.js';
import { buildWeeklyReview, dueReminders, recordDailyHistory, staleBacklog, weekStart } from '../checkins/review.js';
import { parseBareEstimate, parseTimeEstimate } from '../focus/estimator.js';
import { parseInboxKanban } from '../vault/parser.js';
import { autoMoveCompletedToDone, clearColumns, countColumnCards, ensureCardIds, mutateKanban, resetDailyColumn } from '../vault/writer.js';
import { Graduation, countWaiting, loadGraduationState, saveGraduationState, type GraduationResult } from './graduation.js';
import { fsVaultOps, type VaultOps } from '../vault/ops.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('agent');

export interface AgentSettings {
  checkpointTimes: CheckpointTimes;
  /** A short greeting when Obsidian opens (at most every 3 hours). */
  greetOnOpen: boolean;
  /** Adaptive nudges between checkpoints. */
  pulses: boolean;
  /** File what is worth keeping from conversations into notes. */
  capture: boolean;
  /** Work through the capture folder once a day. */
  graduate: boolean;
  /** Notes handled per daily pass. */
  graduatePerDay: number;
  /** Once a day, put the Backlog in priority order. */
  sortBacklog?: boolean;
  /** The Sunday evening review and the weekly Backlog review. */
  weeklyReview?: boolean;
  /** A reminder shortly before a card with a time. */
  timedReminders?: boolean;
  /** When To Do and Doing are both empty, move the top Backlog card to To Do. */
  fillToDo?: boolean;
  /** What the voice can do (cues, script). Changing it starts a fresh conversation. */
  speech?: SpeechStyle;
  /** The assistant's name; empty means the product name. Changing it starts a fresh conversation. */
  name?: string;
  /** What it calls the user; empty means their name from user.md, if any. */
  userTitle?: string;
}

export interface AgentMessage {
  text: string;
  /** What produced it: 'checkpoint:morning', 'pulse', 'focus-nudge', ... */
  source: string;
  /** Notes and files it touched, shown under the message. */
  changes?: NoteChange[];
  /** False for messages that are only shown, never read aloud. */
  speak?: boolean;
}

export interface ReplyHandlers {
  /** Words to show and speak, streamed. The actions block never comes through. */
  onText?(delta: string): void;
  /** What the engine is doing (reading a note...). Shown, not spoken. */
  onStatus?(text: string): void;
  /** A note or file was created, edited or moved during the turn. Shown, not spoken. */
  onChange?(change: NoteChange): void;
}

export interface TurnOutcome {
  text: string;
  actions: VaultAction[];
  /** Notes and files the turn touched. */
  changes?: NoteChange[];
  error?: string;
  interrupted: boolean;
}

/** Builds an engine conversation that starts with the given system prompt. */
export type EngineFactory = (systemPrompt: string, opts?: { readOnly?: boolean }) => EngineSession;

const DEDUP_MS = 10 * 60 * 1000;
const GREETING_GAP_MS = 3 * 60 * 60 * 1000;
const CLEARBOARD_COLUMNS = ['Done', 'Archive'];
/** Longer than this, a reply to "how long?" is a real message, not just the estimate. */
const ESTIMATE_REPLY_MAX_WORDS = 8;
/** A reply to "how long?" that dodges it; gets one local nudge. */
const NOT_SURE = /^(not sure|no idea|no clue|idk|dunno|i don'?t know|unsure|hmm+|who knows)\b/;

export class Agent {
  private config: AgentConfig;
  private engine?: EngineSession;
  private personaKey = '';
  private queue: Promise<unknown> = Promise.resolve();
  private stopCheckpoints?: () => void;
  private kanbanTimer?: number;
  private dailyReset?: Promise<void>;
  private watchdogTimer?: number;
  private graduationTimer?: number;
  private graduationKickoff?: number;
  private graduating = false;
  private lastDelivered = new Map<string, { text: string; at: number }>();
  private running = false;
  readonly focus: FocusTracker;

  constructor(
    private readonly vaultPath: string,
    private readonly store: Store,
    private makeEngine: EngineFactory,
    private settings: AgentSettings,
    private readonly deliver: (m: AgentMessage) => void,
    private readonly vaultOps: VaultOps = fsVaultOps(vaultPath),
    /** What the user has open in Obsidian, or null when off or nothing is open. */
    private readonly workspace: () => WorkspaceSnapshot | null = () => null,
  ) {
    this.config = loadAgentConfig(agentDir(vaultPath));
    this.focus = new FocusTracker(store, (text, source) => this.notify(text, source ?? 'focus'), () => this.getContext(), (session) => {
      const snap = this.readWorkspace();
      return !!snap && isOnTask(session, snap);
    });
  }

  // --- lifecycle ---

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const created = await ensureAgentFiles(this.vaultOps, this.vaultPath);
    if (created.length) logger.info(`Created starter agent files: ${created.join(', ')}`);
    this.config = loadAgentConfig(agentDir(this.vaultPath));

    try {
      if (existsSync(boardFile(this.vaultPath))) await ensureCardIds(this.vaultOps, this.vaultPath);
    } catch (err) {
      logger.error('Card id migration failed', err);
    }

    resumePulses();
    await this.focus.recoverFromDb();
    this.stopCheckpoints = startCheckpoints(this.settings.checkpointTimes, (kind) => this.runCheckpoint(kind));
    this.startKanbanPoll();
    this.startWatchdog();
    // The daily note pass: checked shortly after start (after any greeting) and hourly.
    this.graduationKickoff = window.setTimeout(() => void this.maybeGraduate(), 2 * 60 * 1000);
    this.graduationTimer = window.setInterval(() => void this.maybeGraduate(), 60 * 60 * 1000);
    if (this.settings.pulses) schedulePulse(this.config.userMeta.pulseIntervalMinutes, () => this.runPulse());

    // The first start in a vault: nothing was missed yet, so say hello and offer setup
    // instead of catching up a check-in for a plan the user never made.
    const runs = await this.lastCheckpointRuns();
    const missed = missedCheckpoint(this.settings.checkpointTimes, runs, new Date());
    const firstRun = !(await this.store.getSessionState('welcomed'))
      && !Object.keys(runs).length && !(await this.store.getSessionState('last_greeting'));
    if (firstRun) {
      await this.store.setSessionState('welcomed', String(Date.now()));
      if (missed) {
        runs[missed] = localDate(new Date());
        await this.store.setSessionState('checkpoint_last_run', JSON.stringify(runs));
      }
      if (this.settings.greetOnOpen) {
        await this.store.setSessionState('last_greeting', String(Date.now()));
        void this.runProactive('welcome', 'welcome');
      }
    } else if (missed) {
      void this.runCheckpoint(missed);
    } else if (this.settings.greetOnOpen && !this.isQuietHours()) {
      const last = Number(await this.store.getSessionState('last_greeting') ?? 0);
      if (Date.now() - last > GREETING_GAP_MS) {
        await this.store.setSessionState('last_greeting', String(Date.now()));
        void this.runProactive('startup', 'startup-briefing');
      }
    }
  }

  stop(): void {
    this.running = false;
    this.stopCheckpoints?.();
    this.stopCheckpoints = undefined;
    if (this.kanbanTimer) window.clearInterval(this.kanbanTimer);
    if (this.watchdogTimer) window.clearInterval(this.watchdogTimer);
    if (this.graduationTimer) window.clearInterval(this.graduationTimer);
    if (this.graduationKickoff) window.clearTimeout(this.graduationKickoff);
    this.kanbanTimer = this.watchdogTimer = this.graduationTimer = this.graduationKickoff = undefined;
    cancelPulse();
    this.focus.shutdown();
    this.engine?.close();
    this.engine = undefined;
  }

  /** A new voice: the prompt's speech rules follow it from the next turn. */
  setSpeechStyle(speech: SpeechStyle | undefined): void {
    if (JSON.stringify(speech ?? null) === JSON.stringify(this.settings.speech ?? null)) return;
    this.settings = { ...this.settings, speech };
    this.personaKey = '';
  }

  /** Apply new settings. Checkpoint timers are re-armed. */
  updateSettings(next: AgentSettings): void {
    const promptChanged = next.capture !== this.settings.capture
      || (next.name ?? '') !== (this.settings.name ?? '')
      || (next.userTitle ?? '') !== (this.settings.userTitle ?? '')
      || JSON.stringify(next.speech ?? null) !== JSON.stringify(this.settings.speech ?? null);
    this.settings = next;
    if (promptChanged) this.personaKey = '';
    if (this.running) {
      this.stopCheckpoints?.();
      this.stopCheckpoints = startCheckpoints(next.checkpointTimes, (kind) => this.runCheckpoint(kind));
      if (!next.pulses) cancelPulse();
    }
  }

  /** Switch engines (or engine options). The next turn starts a fresh conversation. */
  setEngineFactory(factory: EngineFactory): void {
    this.makeEngine = factory;
    this.engine?.close();
    this.engine = undefined;
    this.personaKey = '';
  }

  /** Stop the reply in progress (the user started talking over it). */
  interrupt(): void {
    this.engine?.interrupt();
  }

  /** Forget the engine conversation. */
  async resetConversation(): Promise<void> {
    this.engine?.reset();
    await this.store.clearMessages();
  }

  // --- the user talks ---

  async handleUserMessage(text: string, opts: { spoken?: boolean } & ReplyHandlers = {}): Promise<TurnOutcome> {
    const trimmed = text.trim();
    if (!trimmed) return { text: '', actions: [], interrupted: false };
    await this.record('incoming', trimmed, opts.spoken);

    const local = await this.handleLocally(trimmed);
    if (local !== null) {
      opts.onText?.(local);
      await this.record('outgoing', local);
      return { text: local, actions: [], interrupted: false };
    }

    await this.store.setSessionState('break_until', '');
    const outcome = await this.exclusive(async () => {
      const context = await this.getContext();
      const turn = buildTurn('reply', this.config, context, await this.signals(context), {
        activeSessions: await this.store.getActiveSessions(),
        pendingEdit: await getPendingConfigEdit(this.store),
        awaitingEstimate: this.focus.getAwaitingEstimate()?.taskText,
        userText: trimmed,
        spoken: opts.spoken,
        columns: this.readBoard()?.columnOrder,
        workspace: this.readWorkspace(),
      });
      const result = await this.runEngineTurn(turn, opts);
      if (!result.interrupted && !result.error) await this.scheduleAdaptivePulse(context, 0);
      return result;
    });
    if (outcome.text) await this.record('outgoing', outcome.text);
    return outcome;
  }

  /** Commands and short flows handled without the engine. Returns the reply, or null. */
  private async handleLocally(text: string): Promise<string | null> {
    const lower = text.toLowerCase();

    if (lower === '/clear') {
      await this.resetConversation();
      return 'Conversation cleared.';
    }
    if (lower === '/pause') {
      await this.store.setSessionState('agent_paused', '1');
      suppressPulses();
      return 'Paused. No check-ins or nudges until you say /resume.';
    }
    if (lower === '/resume') {
      await this.store.setSessionState('agent_paused', '');
      resumePulses();
      if (this.settings.pulses) schedulePulse(this.config.userMeta.pulseIntervalMinutes, () => this.runPulse());
      return 'Resumed. Check-ins are back on.';
    }
    if (lower === '/status') {
      const paused = await this.isPaused();
      const sessions = await this.store.getActiveSessions();
      return `Agent ${paused ? 'paused' : 'running'}. Active focus sessions: ${sessions.length}.`;
    }

    if (lower === '/graduate') {
      if (!getLayout().captureFolder) return 'Set a capture folder in the settings first.';
      if (this.graduating) return 'Already working through your capture notes.';
      void this.runGraduation().then(async (r) => {
        if (r) await this.reportNotePass(r);
      });
      return `Working through up to ${Math.max(1, this.settings.graduatePerDay)} capture notes now. I'll tell you when it's done.`;
    }

    // Puts the board back as it was before the last repair_board or sort_column.
    if (lower === '/undoboard') {
      const raw = await this.store.getSessionState(BOARD_BACKUP_KEY);
      if (!raw) return 'There is no board repair or sort to undo.';
      if (!(await undoBoardRepair(this.vaultOps, this.vaultPath, JSON.parse(raw) as BoardBackup))) {
        return 'The board has changed since then, so I left it alone.';
      }
      await this.store.setSessionState(BOARD_BACKUP_KEY, '');
      return 'The board is back to how it was.';
    }

    // Two-step board clear so a slip cannot wipe the board.
    if (lower === '/clearboard') {
      const n = countColumnCards(this.vaultPath, CLEARBOARD_COLUMNS);
      if (n === 0) return 'Nothing to clear. Done and Archive are already empty.';
      await this.store.setSessionState('clearboard_pending', '1');
      return `This deletes ${n} card${n === 1 ? '' : 's'} from Done and Archive. Say yes to confirm.`;
    }
    if ((await this.store.getSessionState('clearboard_pending')) === '1') {
      await this.store.setSessionState('clearboard_pending', '');
      if (/^(yes|y|yeah|yep|confirm)\b/.test(lower)) {
        const removed = await clearColumns(this.vaultOps, this.vaultPath, CLEARBOARD_COLUMNS);
        return `Cleared ${removed} card${removed === 1 ? '' : 's'} from Done and Archive.`;
      }
      if (/^(no|n|nope|nah|cancel|stop)\b/.test(lower)) return 'Board clear cancelled.';
    }

    if (/taking a break|need a break|\bbrb\b|stepping away/.test(lower)) {
      await this.store.setSessionState('break_until', new Date(Date.now() + 60 * 60 * 1000).toISOString());
      return "Enjoy your break. I'll be quiet for an hour.";
    }

    // Answer to "how long will it take?" after a card moved into Doing. Only a
    // short reply is taken as the answer; anything longer goes to the engine,
    // which sees the open question (or the new session) in its context.
    const awaiting = this.focus.getAwaitingEstimate();
    if (awaiting) {
      const tz = toIanaZone(this.config.userMeta.timezone);
      const short = text.split(/\s+/).length <= ESTIMATE_REPLY_MAX_WORDS;
      const estimate = parseTimeEstimate(text, this.config.userMeta.timezone) ?? (short ? parseBareEstimate(text) : null);
      if (estimate) {
        this.focus.clearAwaitingEstimate();
        const session = await this.focus.startSession(awaiting.taskText, awaiting.rawLine, estimate, 'user', awaiting.cardId);
        if (!short) return null;
        const at = new Date(session.deadlineAt).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
        return `Got it. I'll check in at ${at}. Go.`;
      }
      if (!awaiting.reprompted && NOT_SURE.test(lower.trim())) {
        this.focus.markReprompted();
        return "Rough guess? Even 'about an hour' helps.";
      }
    }
    return null;
  }

  // --- the daily note pass ---

  /** Runs the pass if it is on, has not run today, and now is a good time. */
  private async maybeGraduate(): Promise<void> {
    if (!this.running || !this.settings.graduate || !getLayout().captureFolder) return;
    if (this.isQuietHours() || (await this.isPaused())) return;
    const state = await loadGraduationState(this.store);
    if (state.lastRun === localDate(new Date())) return;
    const result = await this.runGraduation();
    if (result?.changes.length) await this.reportNotePass(result);
  }

  /** Shows (not speaks) what a note pass did, with the touched notes linked. */
  private async reportNotePass(r: GraduationResult): Promise<void> {
    const parts = [
      r.moved.length ? `moved ${r.moved.length} note${r.moved.length === 1 ? '' : 's'} to your notes folder` : '',
      r.asked.length ? `left ${r.asked.length} question${r.asked.length === 1 ? '' : 's'} in notes` : '',
      r.trashed.length ? `trashed ${r.trashed.length}` : '',
      r.skipped.length ? `left ${r.skipped.length} as they were` : '',
    ].filter(Boolean);
    const text = parts.length ? `Note pass done: ${parts.join('; ')}.` : 'Note pass done: nothing needed attention.';
    await this.notify(text, 'note-pass', { changes: r.changes, speak: false });
  }

  /** One pass over the capture folder. Public for the /graduate command and tests. */
  async runGraduation(): Promise<GraduationResult | null> {
    if (this.graduating) return null;
    this.graduating = true;
    try {
      const pass = new Graduation(this.vaultPath, this.store, (prompt) => this.makeEngine(prompt, { readOnly: true }), this.vaultOps);
      const result = await pass.run(Math.max(1, this.settings.graduatePerDay));
      logger.info(`Note pass: ${result.moved.length} moved, ${result.asked.length} asked, ${result.trashed.length} trashed, ${result.skipped.length} left`);
      return result;
    } catch (err) {
      logger.error('Note pass failed', err);
      return null;
    } finally {
      this.graduating = false;
    }
  }

  /** What the note pass did since the user was last told, or undefined when nothing. */
  private async secondBrainReport() {
    const state = await loadGraduationState(this.store);
    const { moved, asked, trashed } = state.report;
    if (!moved.length && !asked.length && !trashed.length) return undefined;
    return { moved, asked: asked.length, trashed, waiting: countWaiting(this.vaultPath) };
  }

  private async clearSecondBrainReport(): Promise<void> {
    const state = await loadGraduationState(this.store);
    state.report = { moved: [], asked: [], trashed: [] };
    await saveGraduationState(this.store, state);
  }

  // --- engine turns ---

  /** Runs turns one at a time: the engine can only do one conversation turn at once. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private ensureEngine(): EngineSession {
    const c = this.config;
    const st = this.settings;
    const conventions = conventionsFile(this.vaultPath);
    const key = createHash('sha1').update([c.soul, c.identity, c.user, c.goals, String(st.capture), JSON.stringify(st.speech ?? null), st.name ?? '', st.userTitle ?? '', conventions ?? ''].join('\0')).digest('hex');
    if (!this.engine || key !== this.personaKey) {
      // Personality changed (or first turn): start a conversation with the new prompt.
      this.engine?.close();
      this.engine = this.makeEngine(buildSystemPrompt(c, { capture: st.capture, speech: st.speech, name: st.name, userTitle: st.userTitle, conventions }));
      this.personaKey = key;
    }
    return this.engine;
  }

  private async runEngineTurn(prompt: string, handlers: ReplyHandlers = {}): Promise<TurnOutcome> {
    const engine = this.ensureEngine();
    const filter = new ActionStreamFilter();
    let raw = '';
    let changes: NoteChange[] = [];
    const record = (c: NoteChange) => {
      changes = addChange(changes, c);
      handlers.onChange?.(c);
    };
    const result = await engine.turn(prompt, (e) => {
      if (e.type === 'status') return handlers.onStatus?.(e.text);
      if (e.type === 'file') {
        const abs = path.isAbsolute(e.path) ? e.path : path.join(this.vaultPath, e.path);
        // Reported before the tool runs: a file that is not there yet is being created.
        record({ kind: e.kind ?? (existsSync(abs) ? 'updated' : 'created'), path: path.relative(this.vaultPath, abs).split(path.sep).join('/') });
        return;
      }
      raw += e.text;
      const visible = filter.push(e.text);
      if (visible) handlers.onText?.(visible);
    });
    const tail = filter.flush();
    if (tail) handlers.onText?.(tail);

    if (result.interrupted) return { text: parseAgentReply(raw).message, actions: [], changes, interrupted: true };
    if (result.error) {
      logger.error('Engine turn failed', result.error);
      return { text: '', actions: [], interrupted: false, error: result.error };
    }

    const parsed = parseAgentReply(raw);
    if (parsed.rejected.length) logger.warn('Rejected actions', parsed.rejected);
    let text = parsed.message;
    if (parsed.vaultActions.length) {
      const results: ActionResult[] = [];
      const vaultActions: VaultAction[] = [];
      for (const a of parsed.vaultActions) {
        if (a.type === 'set_estimate') results.push(await this.applyEstimate(a.minutes, a.task));
        else vaultActions.push(a);
      }
      if (vaultActions.length) results.push(...await executeVaultActions(this.vaultPath, this.vaultOps, this.store, vaultActions, record));
      this.config = loadAgentConfig(agentDir(this.vaultPath));
      // The engine already says what it did; only failures are added. When it
      // said nothing, describe the actions so the change is not silent.
      const lines = text
        ? results.filter(r => !r.ok || r.always).map(r => r.text)
        : [describeActions(parsed.vaultActions), ...results.map(r => r.text)];
      const addition = lines.filter(Boolean).join('\n');
      if (addition) {
        handlers.onText?.((text ? '\n' : '') + addition);
        text = [text, addition].filter(Boolean).join('\n');
      }
    }
    return { text, actions: parsed.vaultActions, changes, interrupted: false };
  }

  /** The set_estimate action: answers the open "how long?", or corrects a running timer. */
  private async applyEstimate(rawMinutes: number, task?: string): Promise<{ text: string; ok: boolean }> {
    const minutes = Math.round(rawMinutes);
    const wanted = task?.trim().toLowerCase() ?? '';
    const matches = (t: string) => !wanted || t.toLowerCase().includes(wanted) || wanted.includes(t.toLowerCase());
    const awaiting = this.focus.getAwaitingEstimate();
    if (awaiting && matches(awaiting.taskText)) {
      this.focus.clearAwaitingEstimate();
      await this.focus.startSession(awaiting.taskText, awaiting.rawLine, minutes, 'user', awaiting.cardId);
      return { text: `Timer set: ${minutes} minutes on "${awaiting.taskText}".`, ok: true };
    }
    const sessions = await this.store.getActiveSessions();
    const session = wanted ? sessions.find(s => matches(s.taskText)) : sessions.at(-1);
    if (!session) return { text: 'There is no card in Doing to time, so no timer started.', ok: false };
    await this.focus.reestimate(session.id, minutes);
    return { text: `Timer for "${session.taskText}" changed to ${minutes} minutes.`, ok: true };
  }

  /** A check-in the agent starts: build the turn, run it, deliver the result. */
  private async runProactive(kind: Exclude<CheckinType, 'reply'>, source: string, extra: Partial<Pick<TurnOptions, 'drift' | 'weekly' | 'backlogReview'>> = {}): Promise<string | null> {
    if (!this.running || (await this.isPaused())) return null;
    try {
      const report = kind === 'morning_checkpoint' || kind === 'startup' ? await this.secondBrainReport() : undefined;
      const outcome = await this.exclusive(async () => {
        const context = await this.getContext();
        const midnight = new Date();
        midnight.setHours(0, 0, 0, 0);
        const turn = buildTurn(kind, this.config, context, await this.signals(context), {
          activeSessions: await this.store.getActiveSessions(),
          completedToday: await this.store.getCompletedSessions(midnight.toISOString()),
          pendingEdit: await getPendingConfigEdit(this.store),
          columns: this.readBoard()?.columnOrder,
          secondBrain: report,
          ...extra,
        });
        return this.runEngineTurn(turn);
      });
      // A check-in may decide there is nothing worth saying.
      if (outcome.error || !outcome.text || /^skip\.?$/i.test(outcome.text.trim())) return null;
      if (report) await this.clearSecondBrainReport();
      await this.notify(outcome.text, source, { changes: outcome.changes });
      return outcome.text;
    } catch (err) {
      logger.error(`${kind} failed`, err);
      return null;
    }
  }

  private async runCheckpoint(kind: CheckpointKind): Promise<void> {
    const runs = await this.lastCheckpointRuns();
    runs[kind] = localDate(new Date());
    await this.store.setSessionState('checkpoint_last_run', JSON.stringify(runs));
    await this.runProactive(kind, `checkpoint:${kind.replace('_checkpoint', '')}`, await this.weeklyExtras(kind));
  }

  /**
   * What a check-in carries once a week: the review on Sunday evening, and the
   * oldest Backlog cards on the first morning of the week with nothing overdue
   * (overdue cards get the morning's questions first). Public for tests.
   */
  async weeklyExtras(kind: CheckpointKind, now = new Date()): Promise<Partial<Pick<TurnOptions, 'weekly' | 'backlogReview'>>> {
    if (!this.settings.weeklyReview || (await this.isPaused())) return {};
    try {
      const board = this.readBoard();
      if (!board) return {};
      if (kind === 'evening_checkpoint' && now.getDay() === 0) {
        return { weekly: await buildWeeklyReview(board, this.store, this.config.goals, now) };
      }
      if (kind === 'morning_checkpoint') {
        const week = weekStart(now);
        if ((await this.store.getSessionState('backlog_review_week')) === week) return {};
        const vault = (await this.getContext()).vault;
        const stale = staleBacklog(vault.backlogTasks);
        if (vault.overdueTasks.length || !stale.length) return {};
        await this.store.setSessionState('backlog_review_week', week);
        return { backlogReview: stale };
      }
    } catch (err) {
      logger.error('Weekly review failed', err);
    }
    return {};
  }

  private async runPulse(): Promise<void> {
    if (!this.settings.pulses || this.isQuietHours()) return;
    const breakUntil = await this.store.getSessionState('break_until');
    if (breakUntil && new Date(breakUntil).getTime() > Date.now()) return;
    await this.runProactive('pulse', 'pulse');
    const context = await this.getContext();
    await this.scheduleAdaptivePulse(context, Number.MAX_SAFE_INTEGER);
  }

  private async lastCheckpointRuns(): Promise<Partial<Record<CheckpointKind, string>>> {
    try {
      const raw = asObject(parseJson((await this.store.getSessionState('checkpoint_last_run')) ?? '{}'));
      const runs: Partial<Record<CheckpointKind, string>> = {};
      for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') runs[k as CheckpointKind] = v;
      return runs;
    } catch {
      return {};
    }
  }

  // --- delivery ---

  /** Shows (and speaks) a message the agent starts. Same text from the same source within 10 minutes is dropped. */
  private async notify(text: string, source: string, extra: { changes?: NoteChange[]; speak?: boolean } = {}): Promise<void> {
    const clean = text.trim();
    if (!clean || !this.running) return;
    const prev = this.lastDelivered.get(source);
    if (prev && prev.text === clean && Date.now() - prev.at < DEDUP_MS) return;
    this.lastDelivered.set(source, { text: clean, at: Date.now() });
    await this.record('outgoing', clean);
    this.deliver({ text: clean, source, ...(extra.changes?.length ? { changes: extra.changes } : {}), ...(extra.speak === false ? { speak: false } : {}) });
  }

  private async record(direction: 'incoming' | 'outgoing', text: string, spoken = false): Promise<void> {
    await this.store.storeMessage({
      id: randomUUID(),
      channel: spoken ? 'voice' : 'text',
      direction,
      text,
      timestamp: new Date(),
      wasVoiceNote: spoken,
      replied: false,
    });
  }

  // --- context ---

  private async getContext(): Promise<ContextData> {
    await this.resetDailyIfNewDay();
    try {
      const moved = await autoMoveCompletedToDone(this.vaultOps, this.vaultPath);
      if (moved.length) logger.info(`Moved completed cards to Done: ${moved.join(', ')}`);
    } catch (err) {
      logger.error('Auto-move completed cards failed', err);
    }
    this.config = loadAgentConfig(agentDir(this.vaultPath));
    return assembleContext(this.vaultPath, this.config, this.store);
  }

  /** Never lets a workspace glitch break a reply. */
  private readWorkspace(): WorkspaceSnapshot | null {
    try {
      return this.workspace();
    } catch (err) {
      logger.error('Reading the workspace failed', err);
      return null;
    }
  }

  private async signals(context: ContextData) {
    const history = await this.store.getMessages(20, new Date(Date.now() - 24 * 60 * 60 * 1000));
    return detectSignals(context.vault, history, {} as never, {} as never);
  }

  private async isPaused(): Promise<boolean> {
    return (await this.store.getSessionState('agent_paused')) === '1';
  }

  isQuietHours(now = new Date()): boolean {
    const tz = toIanaZone(this.config.userMeta.timezone);
    const local = new Date(now.toLocaleString('en-US', { timeZone: tz }));
    const current = local.getHours() * 60 + local.getMinutes();
    const toMin = (s: string) => {
      const [h, m] = s.split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };
    const start = toMin(this.config.userMeta.quietHoursStart);
    const end = toMin(this.config.userMeta.quietHoursEnd);
    if (start === end) return false;
    return start < end ? current >= start && current < end : current >= start || current < end;
  }

  private async scheduleAdaptivePulse(context: ContextData, lastReplyTimeMs: number): Promise<void> {
    if (!this.settings.pulses || !this.running) return;
    const next = calculateNextPulse(
      { baseIntervalMinutes: this.config.userMeta.pulseIntervalMinutes, minIntervalMinutes: 30, maxIntervalMinutes: 180, backoffAfterIgnored: 3 },
      {
        lastReplyTimeMs,
        hoursSinceLastReply: 0,
        tasksDueToday: context.vault.dueSoon.length,
        inMeetingNow: false,
        consecutiveIgnoredPulses: await this.store.getConsecutiveIgnoredPulses(),
        inQuietHours: this.isQuietHours(),
        onboardingComplete: true,
        activeSessions: [],
      },
    );
    if (next) schedulePulse(next, () => this.runPulse());
  }

  /**
   * One light check per focus session when the user types in notes unrelated to the
   * timed card. The engine may answer SKIP when the notes serve the card after all.
   * Public for tests.
   */
  async checkDrift(now = Date.now()): Promise<void> {
    if (!this.running || !this.settings.pulses || this.isQuietHours() || (await this.isPaused())) return;
    const snap = this.readWorkspace();
    if (!snap) return;
    const sessions = await this.store.getActiveSessions();
    const checked = asArray(parseJson((await this.store.getSessionState('drift_checked')) ?? '[]'))
      .filter((n): n is number => typeof n === 'number');
    const drift = detectDrift(sessions, snap, now, checked);
    if (!drift) return;
    const active = new Set(sessions.map(s => s.id));
    await this.store.setSessionState('drift_checked', JSON.stringify([...checked.filter(id => active.has(id)), drift.session.id]));
    await this.runProactive('focus_drift', 'focus-drift', {
      drift: {
        task: drift.session.taskText,
        runningMin: Math.round((now - new Date(drift.session.startedAt).getTime()) / 60000),
        notes: drift.notes,
      },
    });
  }

  /** Re-arms the pulse loop if it went idle (after quiet hours, a backoff, a failure). */
  private startWatchdog(): void {
    const tick = async () => {
      try {
        if (!this.settings.pulses || arePulsesSuppressed() || isPulseScheduled() || this.isQuietHours()) return;
        if (await this.isPaused()) return;
        if ((await this.store.getConsecutiveIgnoredPulses()) >= 3) return;
        await this.scheduleAdaptivePulse(await this.getContext(), Number.MAX_SAFE_INTEGER);
      } catch (err) {
        logger.error('Watchdog tick failed', err);
      }
    };
    this.watchdogTimer = window.setInterval(() => void tick(), 5 * 60 * 1000);
  }

  // --- kanban focus tracking ---

  private readBoard() {
    const file = boardFile(this.vaultPath);
    return existsSync(file) ? parseInboxKanban(readFileSync(file, 'utf-8')) : null;
  }

  /**
   * Unticks the Daily column once per day. The day turns at 4am, so a habit ticked
   * after midnight still counts for the evening it belongs to. The first run only
   * records the day, so today's ticks stand. Public for tests.
   */
  resetDailyIfNewDay(now = new Date()): Promise<void> {
    this.dailyReset ??= (async () => {
      try {
        const day = localDate(new Date(now.getTime() - 4 * 3600 * 1000));
        const last = await this.store.getSessionState('daily_reset');
        if (last === day) return;
        await this.store.setSessionState('daily_reset', day);
        await this.sortBacklogForTheDay(day);
        if (!last) return;
        const r = await resetDailyColumn(this.vaultOps, this.vaultPath);
        await this.store.setSessionState('daily_missed', JSON.stringify({ date: last, missed: r.missed }));
        await recordDailyHistory(this.store, last, r.missed);
        if (r.done.length) logger.info(`New day: unticked Daily cards ${r.done.join(', ')}`);
      } catch (err) {
        logger.error('Daily reset failed', err);
      } finally {
        this.dailyReset = undefined;
      }
    })();
    return this.dailyReset;
  }

  /**
   * The daily Backlog sort. Cards that score the same keep the user's order, so
   * only dated, goal or focus cards rise. Says so (shown, not spoken) when the
   * order changed; /undoboard reverts it.
   */
  private async sortBacklogForTheDay(day: string): Promise<void> {
    if (!this.settings.sortBacklog || !existsSync(boardFile(this.vaultPath)) || (await this.isPaused())) return;
    try {
      const res = await sortColumnByPriority(this.vaultPath, this.vaultOps, this.store, 'Backlog');
      if (!res.changed) return;
      const top = res.top.map(t => `"${t}"`).join(', ');
      await appendAgentLog(this.vaultOps, day, 'sort', `Backlog by priority. Top: ${top}`);
      await this.notify(`I put your Backlog in priority order. Top: ${top}. Say /undoboard to put it back.`, 'backlog-sort', { speak: false });
    } catch (err) {
      logger.error('Daily Backlog sort failed', err);
    }
  }

  /** One short reminder per card with a time, up to 15 minutes before it. Public for tests. */
  async remindTimedCards(now = new Date()): Promise<void> {
    try {
      if (!this.settings.timedReminders || (await this.isPaused())) return;
      const board = this.readBoard();
      if (!board) return;
      const sent = asArray(parseJson((await this.store.getSessionState('due_reminders')) ?? '[]')).filter((k): k is string => typeof k === 'string');
      const due = dueReminders(board, now).filter(r => !sent.includes(r.key));
      if (!due.length) return;
      await this.store.setSessionState('due_reminders', JSON.stringify([...sent, ...due.map(r => r.key)].slice(-50)));
      for (const r of due) await this.notify(r.text, `due-reminder:${r.key}`);
    } catch (err) {
      logger.error('Timed card reminder failed', err);
    }
  }

  /**
   * With the setting on: when To Do and Doing are both empty, the top Backlog card
   * moves to To Do. At most once a day, so clearing To Do on purpose is not undone
   * twice. Public for tests.
   */
  async fillToDo(now = new Date()): Promise<void> {
    try {
      if (!this.settings.fillToDo || this.isQuietHours(now) || (await this.isPaused())) return;
      const board = this.readBoard();
      if (!board?.columns['To Do'] || board.columns['To Do'].length || (board.columns['Doing'] || []).length) return;
      const day = localDate(now);
      if ((await this.store.getSessionState('todo_fill')) === day) return;
      const vault = (await this.getContext()).vault;
      const open = vault.backlogTasks.filter(t => !t.completed);
      if (!open.length) return;
      // Highest score; among equals, the card nearest the top of the column.
      const top = open.map(task => scorePriority(task, this.config.goals, vault)).reduce((best, s) => (s.score > best.score ? s : best));
      if (!(await mutateKanban(this.vaultOps, this.vaultPath, [{ type: 'move', task: top.task.text, fromColumn: 'Backlog', toColumn: 'To Do' }]))) return;
      await this.store.setSessionState('todo_fill', day);
      await appendAgentLog(this.vaultOps, day, 'move', `${top.task.text}: Backlog to To Do (To Do was empty)`);
      const why = top.reasons.length ? ` (${top.reasons[0].toLowerCase()})` : '';
      await this.notify(`To Do was empty, so I moved "${top.task.text}" up from Backlog${why}.`, 'todo-fill', { changes: [{ kind: 'updated', path: getLayout().boardPath }] });
    } catch (err) {
      logger.error('Filling To Do failed', err);
    }
  }

  private startKanbanPoll(): void {
    const board = this.readBoard();
    const initial = (board?.columns['Doing'] || []).map(t => t.rawLine || t.text);
    void this.store.setSessionState('kanban_doing_snapshot', JSON.stringify(initial));
    this.kanbanTimer = window.setInterval(() => {
      void this.resetDailyIfNewDay();
      void this.pollKanban().then(() => this.fillToDo());
      void this.remindTimedCards();
      void this.checkDrift();
    }, 2 * 60 * 1000);
  }

  /** Diffs the Doing column against the last poll. Public for tests. */
  async pollKanban(): Promise<void> {
    try {
      if (await this.isPaused()) return;
      if (this.isQuietHours()) return;
      // Heal first: a card ticked done in Doing must land in Done so the diff
      // sees it leave Doing and credits its focus session.
      await autoMoveCompletedToDone(this.vaultOps, this.vaultPath);
      const board = this.readBoard();
      if (!board) return;
      const doing = board.columns['Doing'] || [];
      const currentLines = doing.map(t => t.rawLine || t.text);
      const prevLines = asArray(parseJson((await this.store.getSessionState('kanban_doing_snapshot')) ?? '[]'))
        .filter((l): l is string => typeof l === 'string');
      const diff = this.focus.diffDoingTasks(prevLines, currentLines);
      await this.store.setSessionState('kanban_doing_snapshot', JSON.stringify(currentLines));

      // A card renamed in Doing keeps its session (and its pending estimate).
      for (const { from, to } of diff.edited) {
        const task = doing.find(t => (t.rawLine || t.text) === to);
        if (!task) continue;
        const session = (await this.store.getActiveSessions()).find(s => s.rawTaskLine === from);
        if (session) await this.store.updateFocusSession(session.id, { rawTaskLine: to, taskText: task.text });
        const awaiting = this.focus.getAwaitingEstimate();
        if (awaiting?.rawLine === from) this.focus.setAwaitingEstimate(to, task.text, task.id);
      }

      // A session whose card is no longer in Doing (missed by an earlier poll) is closed like a removal,
      // so it cannot keep nudging and trip the WIP guard.
      const inDoing = (s: FocusSession) => doing.some(t => (s.cardId && t.id === s.cardId) || (t.rawLine || t.text) === s.rawTaskLine);
      const orphans = (await this.store.getActiveSessions()).filter(s => !inDoing(s)).map(s => s.rawTaskLine);
      const removedLines = [...new Set([...diff.removed, ...orphans])];

      for (const removedLine of removedLines) {
        const sessions = await this.store.getActiveSessions();
        const removedId = extractCardId(removedLine);
        const match = sessions.find(s => (removedId && s.cardId === removedId) || s.rawTaskLine === removedLine);
        if (!match) {
          const awaiting = this.focus.getAwaitingEstimate();
          if (awaiting && ((removedId && awaiting.cardId === removedId) || awaiting.rawLine === removedLine)) {
            this.focus.clearAwaitingEstimate();
          }
          continue;
        }
        const location = locateRemovedCard(board, removedLine);
        if (location.column === 'Done') {
          await this.focus.completeSession(match.id);
          const actual = Math.round((Date.now() - new Date(match.startedAt).getTime()) / 60000);
          await this.notify(`Completed "${match.taskText}" in ${actual} minutes (estimated ${match.estimatedMinutes}).`, 'focus-nudge');
        } else if (location.task?.pausedNote) {
          await this.focus.parkSession(match.id, location.task.pausedNote);
          await this.notify(`Parked "${match.taskText}": ${location.task.pausedNote}. Timer stopped.`, 'focus-nudge');
        } else if (location.column) {
          await this.focus.cancelSession(match.id);
          await this.notify(`Moved "${match.taskText}" back to ${location.column}. Timer cancelled.`, 'focus-nudge');
        } else {
          await this.focus.cancelSession(match.id);
        }
        await this.focus.scheduleIdlePulse((t, s) => this.notify(t, s ?? 'idle-pulse'), () => this.getContext());
      }

      // Cards stuck in Doing for a week go back to Backlog.
      for (const task of doing) {
        if (!task.id) continue;
        const firstSeen = await this.store.getTaskFirstSeen(task.id, 'Doing');
        if (!firstSeen) continue;
        const days = Math.floor((Date.now() - new Date(firstSeen).getTime()) / 86400000);
        if (days < 7) continue;
        await mutateKanban(this.vaultOps, this.vaultPath, [{ type: 'move', task: task.text, fromColumn: 'Doing', toColumn: 'Backlog' }]);
        const after = this.readBoard();
        if ((after?.columns['Doing'] || []).some(t => t.text === task.text)) {
          logger.error(`Stuck-task move did not persist for "${task.text}"`);
          continue;
        }
        await this.notify(`"${task.text}" has been in Doing for ${days} days. Moved it to Backlog. Bring it back with a plan if it still matters.`, 'stuck-task');
      }

      // Cards dragged into Doing in one go get one message, not one per card.
      const added = diff.added
        .map(line => doing.find(t => (t.rawLine || t.text) === line))
        .filter((t): t is Task => !!t);
      if (added.length) {
        const guard = checkGuard(await this.store.getActiveSessions());
        if (guard.action === 'block') {
          await this.notify(guard.message, 'wip-guard');
        } else {
          const parts: string[] = [];
          if (guard.action === 'warn') {
            await this.store.recordWipOverride();
            const week = await this.store.getWipOverridesThisWeek();
            parts.push(guard.message);
            if (week >= 3) parts.push(`(${week} WIP overrides this week. Raise the limit, or are you overloaded?)`);
          }
          const first = added[0];
          this.focus.setAwaitingEstimate(first.rawLine || first.text, first.text, first.id);
          const names = added.map(t => `"${t.text}"`).join(' and ');
          parts.push(added.length === 1
            ? `Starting ${names}. How long do you think it'll take?`
            : `Starting ${names}. How long for "${first.text}"?`);
          await this.notify(parts.join(' '), guard.action === 'warn' ? 'wip-guard' : 'task-start');
        }
      }
    } catch (err) {
      logger.error('Kanban poll error', err);
    }
  }
}
