# Backlog

Open threads to pick up later. Newest first.

## First-run test on a fresh vault (2026-12-11, fixed in 0.6.2)

Installed 0.6.1 from the GitHub release into a separate Obsidian on an empty vault, changing
nothing, and used it as a new user would. What went wrong, and the fix:
- Four notices at once (no board, no daily folder, no conventions file, plus a midday check-in).
  Now the panel opens once with a welcome that offers one setup step; no notices on first install.
- A midday check-in about "the morning plan" seconds after installing. The first start now marks
  today's past check-ins done and says hello instead.
- "No daily notes folder ... cannot keep out of your daily notes" on a vault that has no daily
  notes. Now it says nothing then, and adopts the folder from Obsidian's Daily notes settings
  when the configured one is missing. A lone Kanban board elsewhere is adopted the same way.
- Replies after several tool rounds had long runs of empty lines (one per Claude Code message).
  Now one paragraph break, only when text follows.
- The conventions draft listed `Daily/` though the vault had no such folder.
What went right: the no-board reply offered to make one, the board and conventions file were made
on a yes, Sam's note got a dated Timeline line, and a new idea became an Inbox note.
Still open: the new note's Timeline quoted the user's typed words with `[Source: voice chat]`.

## Offer to write the vault's conventions file (decided 2026-12-10, built 2026-12-11 in 0.6.0)

Built: `src/vault/conventions.ts`, the `write_conventions` action, the command "Write the
vault conventions file", a settings button and a one-time notice. Prompts now say "follow the
vault's conventions file" when there is one, and give the defaults only when there is none;
"never add maturity tags" and "exactly one type tag" left the prompt (the user's vault
CLAUDE.md says both). Templater templates are filled when they use only title, date and cursor
commands. The engine does not offer the file on its own: a voice offer every session would
nag, so the offer is the one-time notice. Not done: a template with no tag matched by file
name ("Person.md" for people).

Cortana works well in the user's vault because its root `CLAUDE.md` holds the conventions
(note shape, tag table, flat folders) and the engine runs in the vault, so Claude Code loads it.
A new user's vault usually has no such file, and the prompt then imposes the user's own
conventions: the `## Timeline` / `##### References` shape, "exactly one type tag", "never add
maturity tags", and the people|projects|org|concept... tag list.

Plan: on first run (or when asked), if the vault has neither `CLAUDE.md` nor `AGENTS.md`,
Cortana looks at the vault (tags in use and how often, the templates folder and each
template's tags, top-level folders, `.base` filters, whether there is a board) and offers to
write a short conventions file at the vault root. Written only after a yes; the user edits it
from then on. Write `AGENTS.md` with the rules and a one-line `CLAUDE.md` (`@AGENTS.md`), since
Codex loads only `AGENTS.md` and Claude Code prefers `CLAUDE.md`. The conventions now baked
into the prompt become the fallback for vaults with no file, not rules for everyone.
Not a file in the agent folder: one source of truth per vault, readable by every engine and
editable by the user (idea from the second-brain-seed "one core, many doors" convention).

Related gaps found on the way: Templater templates (`<% %>`) are skipped entirely by
`findTemplate`, and many users write templates that way; a template with no type tag (the
user's `New seedling.md`) never matches. The user's vault got an `AGENTS.md` pointer to its
`CLAUDE.md` on 2026-12-10 so Codex reads the conventions too.

## More things done unasked (built 2026-12-09, released in 0.5.0)

The user asked what else Cortana could do proactively and said to build all six ideas.

- Overdue cards: the morning check-in names up to three and asks "today, a new date, or drop
  it?". Acts only on the answer. New `remove_task` action for a drop (never a Daily card,
  `/undoboard` restores it, not offered over MCP).
- Weekly Backlog review: once a week, on the first morning with nothing overdue, the three
  cards longest in Backlog (14+ days) get "do, date or delete?". Age is tracked from the day
  this ships, so the first review comes two weeks later. Age does not raise a card's score:
  old is not the same as important, and it would undo the sort's "ties keep your order".
- Timed cards: one reminder up to 15 minutes before a card with a time today, also in quiet
  hours, since the user set the time. Setting "Remind before timed cards", on.
- Fill To Do: when To Do and Doing are both empty the top Backlog card moves up, once a day.
  Setting "Fill To Do when it is empty", off by default because it moves a card without a yes.
- Goals with no card and the weekly review are one thing: on Sunday the evening check-in
  becomes the review (finished cards, estimates against actual, habits missed from a new
  14-day history of Daily resets, goals no card matches). Setting "Weekly review", on. A
  Sunday evening missed with Obsidian closed is not caught up later.
- Fixed on the way: goals were only read from "- [ ]" lines, but the goals.md template uses
  plain bullets, so goal alignment (25 of the score) never fired for a default setup. Now any
  bullet outside Anti-goals counts, ticked goals are skipped, and filler words ("this",
  "with", "week") no longer tie a card to a goal.

Not done: a "Today" list in the panel, catching up a missed weekly review, "put X on top".

## Sort a column by priority (built 2026-12-09, released in 0.5.0)

The user asked for the Backlog to be prioritised and rearranged on the board itself, not only
in what Cortana suggests. New `sort_column` action: on request ("prioritise my backlog") the
plugin reorders that column by the same priority score, highest first, and says the new top
three. Lines move whole, ties keep the user's order, and `/undoboard` reverts it.
Changed the same day after the user asked "shouldn't it do it proactively?": it also runs
once a day at the 4am day turn (or the first open after it), setting "Keep the Backlog in
priority order", on by default. It is safe to do unasked because ties keep the user's order:
only cards with a due date, a goal word or a link to the current focus rise. When the order
changed it shows one unspoken line with the new top three, logs to `log.md`, and
`/undoboard` reverts. The plugin does the ordering, not the engine, since the engine only
sees the top five scores and a long Backlog would not fit in a reply.
Not done: "put X on top" by voice, and exposing the sort to outside AIs over MCP.
Limit: the score is only due date, goal words, current focus and revenue words, so cards
with none of those stay where they were.

## Backlog cards in the priority ranking (decided 2026-12-08)

The user keeps most tasks in Backlog, so "what should I work on" and the morning top 3 never
saw them: only To Do and Doing were scored. Now Backlog cards are scored too, each line shows
its column, and dated Backlog cards count as overdue / due soon. A Backlog pick comes with an
offer to move it to To Do (moved only after a yes). Not done: staleness for Backlog cards
(sitting there is normal) and a visible "Today" list in the panel.

## Daily column: tick in place, reset each morning (decided 2026-11-21)

The user's board has a `Daily` column of habits. The done-sweep moved ticked cards from every
non-terminal column into Done, so ticking "Run / Workout" and "Learn Russian" carried them out
of Daily. The user asked that Daily cards never move and suggested ticking; they left the rest
to us. Decision: Daily cards are ticked in place (complete_task, or a move to Done/Archive,
ticks them), never moved out by the agent or a board repair (the user can still drag them), and
unticked once a day at 4am local, so a habit ticked after midnight counts for the evening it
belongs to. The first run only records the day. The reset keeps yesterday's unticked cards, and
the context shows "Daily habits: done today / still open / missed yesterday" for check-ins.
Considered and dropped: recreating cards each day (loses ids, churns the file) and a per-habit
streak history (more state than the check-ins need for now).

## Project site, like gbrain.io/personal (added 2026-11-20, built 2026-12-11)

Built: `site/`, on GitHub Pages at https://fabianferno.github.io/obsidian-cortana/. Pages over
Vercel: a static page needs no build or functions, it deploys from the repo with no second
service, and it carries no analytics, matching "no telemetry". The hero is the real exchange
from the README screenshot run, streamed word by word; fonts (DM Sans) are self-hosted (no Google
requests). Not done: a custom domain.

The user wants a public site for Cortana in the style of https://gbrain.io/personal: one
page that says what it is, who it is for and how to get it. Open questions: where it is
hosted, what domain, and whether it waits on the name decision (launch checklist) and the
direction picked in the gbrain thread below, since both change what the page says.

## Declarative settings (getSettingDefinitions)

Done in code (2026-11-20), not yet released: `src/plugin/settings.ts` builds one list of
rows. Obsidian 1.13+ draws it from `getSettingDefinitions()` (so settings show in settings
search), older versions draw the same rows through `display()`. Rows that depend on another
setting use `visible`; changes that add, hide or reword rows call `update()`.
Still to check by hand in Obsidian 1.15: rows show their name and description, switching
engine / listen / speak redraws, voice pickers load, the shortcut recorder works, and
searching "Whisper" or "Soniox" in settings finds the rows.

## More like gbrain Personal: an assistant that works with any AI

**Decided and built 2026-11-20 (not yet released): every AI can reach the vault.** A local
MCP server in the plugin (`src/mcp/`), off by default, 127.0.0.1 only, bearer token. Tools:
get_context, search_notes, read_note, capture_note, remember, add_task, move_task, all
through the existing readers and writers. Checked with the official MCP SDK client
(1.32.2, protocol 2025-11-25) and unit tests for the stateless 2026-07-28 protocol.

Why this over "Cortana drives more engines": the user spends the day in Claude Code, Codex,
Grok and Claude web. Driving more engines only helps inside Obsidian; serving MCP makes the
vault the one memory every app reads and writes, which is what gbrain Personal does. Local
apps work today with no new accounts and nothing sent out.

Next steps, in order:

- Manual check in Obsidian 1.15: turn it on, connect Claude Code with Copy setup, ask it
  "what am I working on" and "note that Maria is moving to Lisbon".
- Web apps (claude.ai, ChatGPT, grok.com, Claude Desktop connectors) call MCP from their
  cloud: they need a public HTTPS URL, and claude.ai / ChatGPT expect OAuth. Options: a
  guide for the user's own tunnel (cloudflared, Tailscale Funnel), or a hosted relay. Both
  break "nothing leaves the computer" and need a Network use entry. Decide before building.
- If Cortana's own engine (Claude Code) is set up with the server at user scope, it sees
  the same tools. Harmless (same rules), but check it does not slow its start.
- Packaged prompts on top (MCP prompts): a brief on a person before a call, a weekly review.

Original notes from 2026-11-18:

Goal from the user: Cortana as a personal assistant that can use any engine as its brain,
closer to https://gbrain.io/personal.

Where we stopped: this question was still open.

> On a normal day, when you are in Grok or Claude web rather than Obsidian, what do you
> wish it already knew or could do?

What the user runs day to day:

- Grok bots, heavily.
- Claude Code for most dev.
- Claude web for research and daily AI needs.
- ChatGPT and Gemini for general questions.
- Gemini and Antigravity for UI work and image generation.
- Others in the audience run OpenClaw and similar agent setups.

What gbrain Personal is (read 2026-11-18):

- One memory at one MCP address. Claude, ChatGPT, Claude Code, Codex, Cursor, OpenClaw,
  Hermes and Grok bots all read and write the same notes (people, projects, decisions).
- Plain markdown files the user can read, correct and export.
- Connectors signed in once: Gmail, calendar, meeting notes, GitHub, Notion.
- Ready-made skills: Learn How I Talk (reads mail, files every person and company, learns
  the user's writing voice), Deep Person Brief (a brief before a call), Inbox Cleanup.
- Repeating skills run on the AI's own scheduled tasks. The AI the user already pays for
  does the thinking.

How Cortana compares today:

- Already there: markdown memory, people notes, personality files, check-ins, filing what
  the user mentions, the daily note pass.
- Opposite direction: Cortana calls an engine (Claude Code, Codex, Antigravity). gbrain is
  called by the AIs.
- Missing: connectors (mail, calendar) and packaged skills.

"Any engine as brain" can mean two builds. Decide which, or the order:

- **Cortana drives more engines.** Only works for things with a CLI or API on the user's
  machine. Candidates: Gemini CLI, Grok through an API key, OpenClaw, a plain API-key
  engine (this is also the "Wider" option in the brainstorm below).
- **Every AI can reach the vault.** The gbrain model: Cortana exposes the vault memory and
  its tested writers (note, people, board, timeline) over MCP. This is the only way Grok,
  Claude web, ChatGPT and Gemini chat can take part, since Cortana cannot drive those apps.
  - Local agents (Claude Code, Codex, Cursor, OpenClaw) can connect on the same machine.
  - Web apps need a public address (a tunnel or a hosted relay). That runs against the
    current "no server" rule and needs a new entry under the README's "Network use".
  - The rules must hold for outside AIs too: never the daily folder, personality edits
    need a yes, the user's lines are never rewritten, vault writes go through `VaultOps`.

Other ideas to weigh once the direction is picked:

- Connectors: calendar and mail read into people notes and the per-turn context.
- Packaged skills on top of the memory: a brief on a person before a call, learn how the
  user writes, a weekly review.
- Importing chats from other AIs (exports from ChatGPT, Claude, Grok) into capture notes.

## Product brainstorm: what to offer before the directory launch

**Decided 2026-11-20: deeper, not wider.** From market research (official plugin stats,
2026-11-20):

- Month-one installers: Obsidian users who already run Claude Code or Codex in their vault.
  It is the dominant AI pattern now: Claudian 2.77M downloads (since 2025-12), Copilot V4
  pivoted to using the Claude Code / Codex login, Agent Client 341k, obsidianmd/obsidian-skills
  53k stars. So there is no need for an API-key engine before launch, and Copilot already
  serves API-key users.
- "No API key, uses your subscription" is no longer a differentiator. Conversational voice
  plus accountability is open: direct "talk to your vault" plugins are all under 2k
  downloads. Pitch: the voice and accountability layer for your Claude Code vault, next to
  Claudian, not against it.
- What keeps them a month later: the daily rhythm (briefing, focus nudges), which needs a
  board. Many in this crowd have none, and the Kanban plugin has not released since
  2024-05-31 (now under community-archive). Built 2026-11-20: Cortana makes a board on
  request (create_board action, "Create a board" command, settings button), does not nag
  when there is none, and the README says the Kanban plugin is optional.
- MCP overlaps with Local REST API (865k, has an MCP server since 2026). Cortana's angle:
  curated memory, people and project filing, guarded writes, not raw file access.
- Launch channels: forum Share & showcase (Plugins), r/ObsidianMD, "Claude Code + Obsidian"
  YouTube creators, obsidianstats weekly round-ups.

Original notes from 2026-11-16:

Where we stopped: the first question was still open.

> Who do you picture installing Cortana in its first month, and what would make them
> still use it a month later?

Context for picking it back up:

- Today Cortana fits people who already have Claude Code, Codex or Antigravity installed
  and signed in, and who run their day from a kanban board in the vault. That is a small
  slice of Obsidian users.
- So the biggest pre-launch choice is direction:
  - **Wider:** make setup easier for people without a coding-agent CLI, for example an
    engine that works with just an API key, a guided first run, and working without a
    board or daily folder.
  - **Deeper:** go further for people who have a CLI, with more of what they already
    use (check-ins, focus, filing notes, the daily note pass).
- Answer the audience question first, then lay out approaches.

## Launch checklist (from the 2026-11-16 readiness review)

Done in 0.3.0:

- Renamed to Cortana: plugin id, repo and home folder (old folder and question
  callouts migrate).
- Setup warnings show once per path.
- The daily note pass is off by default.
- Vault writes go through Obsidian (`VaultOps.process`).
- Fixed a crash when the panel is a background tab, and an agent that could still
  start after the plugin was disabled.

Still open:

- **Name decision.** Decided 2026-11-20: keep "Cortana" as the product name and id,
  knowing the trademark risk below. Mitigations done: users can rename the assistant
  ("Its name" setting), "Chief" is gone by default ("What it calls you" setting), and the
  README says Cortana is a Microsoft trademark and the project is not affiliated.
  Research 2026-11-20 (not legal advice):
  - Microsoft's CORTANA registrations are live: US 2841558 renewed 2024, US 5176726
    registered 2017. Cortana is still a lead character in Halo: Campaign Evolved (2026).
    So the mark is not abandoned, even though the Windows assistant was retired in 2023.
  - Being open source and free is no defence. Free distribution counts as "use in
    commerce" (Planetary Motion v. Techsplosion), and Neo4j v. PureThink found
    infringement by an open source fork.
  - Microsoft's brand guidelines bar using its marks in the name of a product or app,
    "irrespective of whether ... non-profit".
  - Cortana is a voice assistant, the same kind of product Microsoft's Cortana was, and
    "Chief" plus "Hi Chief, I'm Cortana" copy Halo. Both make confusion more likely.
  - No sign that Microsoft has gone after hobby GitHub projects called Cortana. For
    example, brandonvers/Cortana carries a "not affiliated, Microsoft trademark"
    disclaimer. Microsoft does police its marks: Xbox (pet goods), Age of Empires
    (opposition), Lindows (lawsuits).
  - Obsidian's policy only protects the "Obsidian" mark, so the review will not stop it.
    A complaint would go to GitHub or Obsidian.
  - The plugin id can't change after listing. Renaming later means a new listing, and
    every user has to reinstall.
  - Middle path: a neutral product name and id, and the user can name their own
    assistant (a "What should I call it" setting), with no "Chief" by default.
  - User picked the middle path (2026-11-20). Built: settings "Its name" and "What it
    calls you" (empty = product name / the name in user.md), "Chief" removed, identity.md
    template no longer has a Name section. The product name stays Cortana (see above).
    If it ever has to change: the id, `~/.obsidian-cortana`, the CSS prefix and the
    commands need a migration like 0.3.0's, and existing users keep "Cortana" as their
    assistant name.
  - Candidates checked 2026-11-20 against the Obsidian directory (10,619 plugins) and a
    web search for AI apps. Clash: Hark (Brett Adcock's AI assistant), Keel (Keel Labs,
    local-first markdown AI), Vesper (Vesper AI, check-in coach), Wren (WrenAI), Lumen,
    Echo, Nudge, Tempo, Muse (taken in the directory). Clean so far: Coxswain, Orla
    (only a Shopify marketing tool), Brio (interview coach, business phone line). A
    USPTO search is still worth doing on the final pick.
- **README.**
  - Done 2026-12-11: screenshot of the panel near the top (`docs/images/panel.png`), taken
    from a real run in a separate Obsidian instance on a demo vault, never the user's vault.
  - Done 2026-11-20: Credits section (transformers.js Apache-2.0, ONNX Runtime MIT, Whisper MIT).
  - Done 2026-12-11: install section points at the directory. Cortana was already listed
    (community.obsidian.md/plugins/cortana, owned by the user's account) when we went to
    submit it. The directory's automated review of 0.5.0: releases, network and build
    verification pass; warnings for fs and child_process (inherent: it drives a CLI and keeps
    state in ~/.obsidian-cortana), a clipboard note (MCP "Copy setup"), the deprecated
    display() (kept on purpose for Obsidian < 1.13, see Declarative settings), and a tar
    advisory, fixed by dropping onnxruntime-node (never bundled; main.js unchanged).
- **Manifest:** done 2026-11-20, `authorUrl` added. Add `fundingUrl` only if taking donations.
- **Submission notes:** done 2026-11-20, `docs/submission-notes.md` (ONNX download, local
  MCP server, CLI, files outside the vault). Paste from it when submitting.
- **Settings search:** done in code, waiting on the manual check (see Declarative
  settings above).
- **Internal spec:** decided 2026-11-20, keep it public. It has no personal details, and it
  documents the second-brain design for contributors.
- **Search:** decided 2026-11-20, keep `fs`. Reads through `fs` are allowed (CLAUDE.md), and it
  keeps search testable without Obsidian.

## Cortana visual

- Currently shipping the classic circle: a thick, darker outer ring with a bright inner
  ring. It is big with a "Hi Chief, I'm Cortana." greeting on the empty panel, and
  small in the top bar once chatting. It uses the theme accent colour.
- The user is looking for a reference for the final look. Tried and rejected:
  - an equalizer whose bars form a woman's head in profile
  - a plain bar spectrum
  - ring options: twin rings, glowing orb, sweeping arc, ring of dots, sonar
- Swapping it means changing the circle's CSS block in `styles.css` and
  `createOrb` in `src/plugin/view.ts`.
- Idea for later: drive the motion from real audio levels. Mic levels are available
  through the VAD while hearing; cloud TTS audio could be analysed while speaking.
  The system voice (speechSynthesis) exposes no levels.
