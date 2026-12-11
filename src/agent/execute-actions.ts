// agent/execute-actions.ts - runs the actions an engine asked for.
//
// Every write goes through the tested writers so the board and config files
// keep their format. Returns one result line per action that has something to
// report: `ok: false` when it did not do what was asked (card not found, edit
// rejected), `ok: true` for results worth saying when the engine said nothing.

import type { PendingConfigEdit, VaultAction } from '../config/types.js';
import type { Store } from '../store/store.js';
import { mutateKanban, findDailyCard, appendMemoryEntry, updateCardDeadlineByTitle, editCardText, createBoard, sortColumn, removeCard } from '../vault/writer.js';
import { getVaultState } from '../context/vault-state.js';
import { scorePriority } from '../brain/priority.js';
import { loadAgentConfig } from '../config/loader.js';
import { handlePersonMention } from '../journal/people.js';
import { handleLiteratureMention } from '../journal/literature.js';
import { captureToNote } from '../journal/capture.js';
import { applyConfigEdit, describeEdit, GATED_FILES } from '../config/editor.js';
import { agentDir, getLayout } from '../config/paths.js';
import type { NoteChange } from './changes.js';
import { createLogger } from '../utils/logger.js';
import { vaultRel, type VaultOps } from '../vault/ops.js';
import { repairBoard } from '../vault/repair.js';
import { conventionsFile, writeConventions } from '../vault/conventions.js';
import { localDate } from '../checkins/scheduler.js';

const logger = createLogger('actions');

export const PENDING_EDIT_KEY = 'pending_config_edit';
/** The board before the last repair_board, sort_column or remove_task, for /undoboard. */
export const BOARD_BACKUP_KEY = 'board_repair_backup';
const PENDING_EDIT_TTL_MS = 30 * 60 * 1000;

/**
 * The config edit proposed but not yet answered. It expires, so a proposal
 * ignored yesterday cannot be applied by an unrelated "yes" today.
 */
export async function getPendingConfigEdit(store: Store, now = Date.now()): Promise<PendingConfigEdit | null> {
  const raw = await store.getSessionState(PENDING_EDIT_KEY);
  if (!raw) return null;
  try {
    const pending = JSON.parse(raw) as PendingConfigEdit;
    if (now - new Date(pending.proposedAt).getTime() > PENDING_EDIT_TTL_MS) {
      await store.setSessionState(PENDING_EDIT_KEY, '');
      return null;
    }
    return pending;
  } catch {
    return null;
  }
}

/**
 * Reorders one column by the priority score (see sortColumn) and keeps the old
 * board for /undoboard. `ranked` is false when no card scored, so nothing could move.
 */
export async function sortColumnByPriority(vaultPath: string, ops: VaultOps, store: Store, column: string): Promise<{ found: boolean; ranked: boolean; changed: boolean; top: string[] }> {
  const state = await getVaultState(vaultPath, store);
  const goals = loadAgentConfig(agentDir(vaultPath)).goals;
  let ranked = false;
  const res = await sortColumn(ops, vaultPath, column, task => {
    const { score } = scorePriority(task, goals, state);
    if (score > 0) ranked = true;
    return score;
  });
  const changed = res.before !== res.after;
  if (changed) await store.setSessionState(BOARD_BACKUP_KEY, JSON.stringify({ before: res.before, after: res.after }));
  return { found: res.found, ranked, changed, top: res.order.slice(0, 3) };
}

export interface ActionResult {
  text: string;
  ok: boolean;
  /** Said even when the engine spoke: it could not know this result (a sort's new order). */
  always?: boolean;
}

export async function executeVaultActions(
  vaultPath: string,
  ops: VaultOps,
  store: Store,
  actions: VaultAction[],
  onChange: (change: NoteChange) => void = () => undefined,
): Promise<ActionResult[]> {
  const results: ActionResult[] = [];
  const fail = (text: string) => results.push({ text, ok: false });
  const done = (text: string) => results.push({ text, ok: true });
  const board = () => onChange({ kind: 'updated', path: getLayout().boardPath });
  const captured = (r: { action: 'appended' | 'created'; filePath: string }) =>
    onChange({ kind: r.action === 'created' ? 'created' : 'updated', path: vaultRel(vaultPath, r.filePath) });

  for (const action of actions) {
    try {
      switch (action.type) {
        case 'move_task': {
          const daily = findDailyCard(vaultPath, action.task);
          if (daily && action.to !== 'Done' && action.to !== 'Archive') {
            fail(`"${action.task}" is a Daily card, so it stays in Daily. Ticking it marks it done for today.`);
            break;
          }
          if (daily?.ticked) break; // already done today
          const changed = await mutateKanban(ops, vaultPath, [{ type: 'move', task: action.task, fromColumn: action.from, toColumn: action.to }]);
          if (!changed) fail(`I couldn't find "${action.task}" on the board, so nothing moved.`);
          else board();
          break;
        }
        case 'complete_task': {
          if (findDailyCard(vaultPath, action.task)?.ticked) break; // already done today
          const changed = await mutateKanban(ops, vaultPath, [{ type: 'move', task: action.task, fromColumn: action.from, toColumn: 'Done' }]);
          if (!changed) fail(`I couldn't find "${action.task}" on the board, so nothing was marked done.`);
          else board();
          break;
        }
        case 'add_task':
          if (await mutateKanban(ops, vaultPath, [{ type: 'add', task: action.text, toColumn: action.column }])) board();
          else fail(`There is no "${action.column}" column on the board, so "${action.text}" was not added.`);
          break;
        case 'reschedule_task': {
          const moved = await updateCardDeadlineByTitle(ops, vaultPath, action.task, action.newDate);
          if (moved) {
            done(`Moved "${action.task}" to ${action.newDate}.`);
            board();
          }
          else fail(`I couldn't find "${action.task}" on the board, so nothing moved.`);
          break;
        }
        case 'edit_task': {
          const res = await editCardText(ops, vaultPath, action.task, action.text);
          if (res === 'edited') board();
          else if (res === 'not_found') fail(`I couldn't find "${action.task}" on the board, so nothing changed.`);
          else if (res === 'ambiguous') fail(`More than one card is called "${action.task}", so I changed none. Which one did you mean?`);
          else if (res === 'empty') fail(`That would leave "${action.task}" with no text, so nothing changed.`);
          break;
        }
        case 'repair_board': {
          const res = await repairBoard(ops, vaultPath, action.content);
          if (!res.ok) {
            fail(`I didn't save the board repair: ${res.problems.slice(0, 3).join('; ')}. The board is unchanged.`);
          } else if (res.changed) {
            await store.setSessionState(BOARD_BACKUP_KEY, JSON.stringify(res.backup));
            board();
          }
          break;
        }
        case 'remove_task': {
          if (findDailyCard(vaultPath, action.task)) {
            fail(`"${action.task}" is a Daily card, so I left it. Delete it on the board if you no longer want the habit.`);
            break;
          }
          const res = await removeCard(ops, vaultPath, action.task);
          if (!res) fail(`I couldn't find "${action.task}" on the board, so nothing was removed.`);
          else {
            await store.setSessionState(BOARD_BACKUP_KEY, JSON.stringify(res));
            board();
          }
          break;
        }
        case 'sort_column': {
          const res = await sortColumnByPriority(vaultPath, ops, store, action.column);
          const top = res.top.map(t => `"${t}"`).join(', ');
          if (!res.found) fail(`There is no "${action.column}" column on the board, so nothing was sorted.`);
          else if (!res.ranked) fail(`No card in ${action.column} has a due date or matches a goal, so there is nothing to sort by. It is unchanged.`);
          else if (!res.changed) results.push({ text: `${action.column} is already in priority order. Top: ${top}.`, ok: true, always: true });
          else {
            results.push({ text: `Sorted ${action.column} by priority. Top: ${top}. Say /undoboard to put it back.`, ok: true, always: true });
            board();
          }
          break;
        }
        case 'create_board':
          if (await createBoard(ops, vaultPath)) onChange({ kind: 'created', path: getLayout().boardPath });
          else fail(`There is already a board at "${getLayout().boardPath}", so I left it as it is.`);
          break;
        case 'write_conventions': {
          const existing = conventionsFile(vaultPath);
          const written = existing ? null : await writeConventions(ops, vaultPath, localDate(new Date()));
          if (!written) fail(`The vault already has ${existing ?? 'a conventions file'}, so I left it as it is.`);
          else for (const file of written) onChange({ kind: 'created', path: file });
          break;
        }
        case 'note': {
          const res = await captureToNote(ops, vaultPath, { title: action.title, noteType: action.noteType, text: action.text, ...(action.source ? { source: action.source } : {}) });
          logger.info(`Captured to ${res.filePath} (${res.action})`);
          captured(res);
          break;
        }
        case 'people_note':
          captured(await handlePersonMention(ops, action.name, action.note, vaultPath));
          break;
        case 'literature_note':
          captured(await handleLiteratureMention(ops, action.title, action.noteType, action.source, action.note, vaultPath));
          break;
        case 'update_memory':
          await appendMemoryEntry(ops, vaultPath, action.observation);
          onChange({ kind: 'updated', path: `${getLayout().agentFolder}/memory.md` });
          break;
        case 'propose_config_edit': {
          // Writes nothing: stash it. The next turn's context carries the
          // proposal so the engine can read the user's yes or no.
          if (!GATED_FILES.includes(action.file)) {
            logger.warn(`propose_config_edit rejected for ungated file ${action.file}`);
            break;
          }
          const pending: PendingConfigEdit = {
            edit: {
              file: action.file,
              section: action.section,
              operation: action.operation,
              content: action.content,
              ...(action.match ? { match: action.match } : {}),
              ...(action.field ? { field: action.field } : {}),
            } as PendingConfigEdit['edit'],
            rationale: action.rationale,
            proposedAt: new Date().toISOString(),
          };
          await store.setSessionState(PENDING_EDIT_KEY, JSON.stringify(pending));
          logger.info(`Config edit proposed: ${describeEdit(pending.edit)}`);
          break;
        }
        case 'apply_config_edit': {
          const pending = await getPendingConfigEdit(store);
          if (!pending) {
            fail("There's no pending change to apply any more, so nothing changed.");
            break;
          }
          const result = await applyConfigEdit(ops, vaultPath, pending.edit);
          await store.setSessionState(PENDING_EDIT_KEY, '');
          if (result.ok) {
            done(`Done. ${pending.edit.file} updated.`);
            onChange({ kind: 'updated', path: `${getLayout().agentFolder}/${pending.edit.file}` });
          }
          else fail(`I couldn't make that change: ${result.reason}`);
          break;
        }
        case 'discard_config_edit':
          await store.setSessionState(PENDING_EDIT_KEY, '');
          break;
      }
    } catch (err) {
      logger.error(`Action ${action.type} failed`, err);
      fail(`Something went wrong with ${action.type.replace(/_/g, ' ')}.`);
    }
  }
  return results;
}
