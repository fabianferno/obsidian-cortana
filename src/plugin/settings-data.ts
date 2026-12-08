// plugin/settings-data.ts - the settings shape, defaults and migration (no Obsidian imports, so tests can load it).

import { ENGINES, type EngineName } from '../engines/index.js';
import { DEFAULT_LAYOUT, type VaultLayout } from '../config/paths.js';
import { DEFAULT_CHECKPOINT_TIMES, type CheckpointTimes } from '../checkins/scheduler.js';

export const STT_CHOICES = ['local', 'sarvam', 'soniox'] as const;
export const TTS_CHOICES = ['system', 'elevenlabs', 'sarvam', 'soniox', 'off'] as const;
export type SttChoice = (typeof STT_CHOICES)[number];
export type TtsChoice = (typeof TTS_CHOICES)[number];

/** Settings holding plain text, edited with the generic text field. */
export type StringSettingKey = {
  [K in keyof CortanaSettings]: CortanaSettings[K] extends string ? K : never;
}[keyof CortanaSettings];

export interface CortanaSettings {
  /** What the assistant is called. Empty means the product name. */
  assistantName: string;
  /** What the assistant calls the user ("Sam", "boss"). Empty: their name from user.md, if any. */
  userTitle: string;

  engine: EngineName;
  /** Optional full path per engine, when it is not on PATH. */
  engineBin: Record<EngineName, string>;
  model: string;
  permissions: 'edit' | 'full';
  extraArgs: string;

  layout: VaultLayout;
  checkpointTimes: CheckpointTimes;
  greetOnOpen: boolean;
  pulses: boolean;
  capture: boolean;
  graduate: boolean;
  /** Once a day, put the Backlog in priority order. */
  sortBacklog: boolean;
  /** The Sunday evening review and the weekly Backlog review. */
  weeklyReview: boolean;
  /** A reminder shortly before a card with a time. */
  timedReminders: boolean;
  /** When To Do and Doing are both empty, move the top Backlog card to To Do. */
  fillToDo: boolean;
  graduatePerDay: number;
  /** Show the agent which note is open and what is selected (never daily notes or the board). */
  seeWorkspace: boolean;

  stt: SttChoice;
  tts: TtsChoice;
  speakProactive: boolean;
  bargeIn: boolean;
  /** Start listening as soon as the panel opens. */
  listenOnOpen: boolean;
  /** System-wide shortcut (Electron accelerator) for one spoken question. Empty is off. */
  globalShortcut: string;
  localSttModel: string;
  /** OS voice name; empty means the system default voice. */
  systemVoice: string;
  /** System voice rate, 1 = normal. */
  speechRate: number;
  /** Names of secrets in Obsidian's secret storage (not the keys themselves). */
  sarvamSecret: string;
  sonioxSecret: string;
  elevenlabsSecret: string;
  elevenlabsVoice: string;
  elevenlabsModel: string;
  sarvamSttLanguage: string;
  sarvamTtsModel: string;
  sarvamTtsSpeaker: string;
  sarvamTtsLanguage: string;
  sonioxSttModel: string;
  sonioxTtsModel: string;
  sonioxTtsVoice: string;
  sonioxLanguage: string;

  /** Run the local MCP server so other AIs on this computer can use the vault. */
  connectAis: boolean;
  mcpPort: number;
  /** Let connected AIs file notes, remember facts and change the board (otherwise read only). */
  mcpWrites: boolean;
}

export const DEFAULT_SETTINGS: CortanaSettings = {
  assistantName: '',
  userTitle: '',

  engine: 'claude',
  engineBin: { claude: '', codex: '', antigravity: '' },
  model: '',
  permissions: 'edit',
  extraArgs: '',

  layout: { ...DEFAULT_LAYOUT },
  checkpointTimes: { ...DEFAULT_CHECKPOINT_TIMES },
  greetOnOpen: true,
  pulses: true,
  capture: true,
  // Off until the user turns it on: it moves notes, so it should never start by surprise.
  graduate: false,
  sortBacklog: true,
  weeklyReview: true,
  timedReminders: true,
  fillToDo: false,
  graduatePerDay: 5,
  seeWorkspace: true,

  stt: 'local',
  tts: 'system',
  speakProactive: true,
  bargeIn: false,
  listenOnOpen: false,
  globalShortcut: 'Alt+Shift+Space',
  localSttModel: 'Xenova/whisper-base.en',
  systemVoice: '',
  speechRate: 1,
  sarvamSecret: '',
  sonioxSecret: '',
  elevenlabsSecret: '',
  elevenlabsVoice: 'JBFqnCBsd6RMkjVDRZzb',
  elevenlabsModel: 'eleven_flash_v2_5',
  sarvamSttLanguage: 'unknown',
  sarvamTtsModel: 'bulbul:v3',
  sarvamTtsSpeaker: '',
  sarvamTtsLanguage: 'en-IN',
  sonioxSttModel: 'stt-rt-v3',
  sonioxTtsModel: 'tts-rt-v2',
  sonioxTtsVoice: 'Adrian',
  sonioxLanguage: 'en',

  // Off until the user turns it on: it opens a local port.
  connectAis: false,
  mcpPort: 27150,
  mcpWrites: true,
};

/** Fills in anything missing from saved settings (older versions, hand edits). */
export function mergeSettings(saved: Partial<CortanaSettings> | null | undefined): CortanaSettings {
  // Settings from 0.1.x: 'local' speech was Kokoro, now the system voice.
  // agentName from 0.2.x: the name is now always Cortana.
  const { localVoice: _voice, localSpeed: _speed, agentName: _name, ...s } = (saved ?? {}) as Partial<CortanaSettings> & { localVoice?: unknown; localSpeed?: unknown; agentName?: unknown };
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    engineBin: { ...DEFAULT_SETTINGS.engineBin, ...(s.engineBin ?? {}) },
    layout: { ...DEFAULT_SETTINGS.layout, ...(s.layout ?? {}) },
    checkpointTimes: { ...DEFAULT_SETTINGS.checkpointTimes, ...(s.checkpointTimes ?? {}) },
    engine: ENGINES.includes(s.engine as EngineName) ? (s.engine as EngineName) : DEFAULT_SETTINGS.engine,
    tts: TTS_CHOICES.includes(s.tts as TtsChoice) ? (s.tts as TtsChoice) : DEFAULT_SETTINGS.tts,
  };
}

/** Splits extra CLI args, honouring simple quotes. */
export function parseExtraArgs(raw: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}
