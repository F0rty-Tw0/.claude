#!/usr/bin/env node
// PostToolUse clock for subagents: a brief says `Expected: N min`, but the agent
// cannot see time pass. Past 1x and 1.5x of N this adds one line with the elapsed
// minutes. An executor also hears once when it has read READ_LIMIT tokens and changed no
// file yet. The main session hears nothing. Never blocks; any error exits 0 silently.
const fs = require('fs');
const os = require('os');
const path = require('path');

const MINUTE = 60_000;
const NOTICE_AT = [1, 1.5];
const SAFE_ID = /^[\w-]+$/;
const STATE_FILE = /^agent-clock-.*\.json$/;
const NO_BRIEF_RECHECK_MS = 10 * MINUTE;
const PRUNE_AGE_MS = 7 * 24 * 60 * MINUTE;
const ESTIMATE = /Expected: (\d+) min(?:utes)?\b(.*)/;
// `20 min per phase file` and `15 min for A, 30 min for B` cover several slices, so N is no total to count against.
const SLICES = /^(?: per\b|(?: for [^,]+)?, \d+ min)/;

const READ_LIMIT = 120_000;
const TAIL_BYTES = 256 * 1024;
const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit'];
const COMMAND_LIMIT = 20_000;
// Notes, logs and helper scripts are no change to the work: temp folders, scratchpads, job folders, Claude's own state, and any path in a variable.
const SCRATCH_FOLDER = String.raw`(?:(?:/private)?(?:/tmp/|/var/folders/)|/dev/|\S*(?:scratchpad|/jobs/[^/\s]+/tmp/|/AppData/Local/Temp/|/\.claude/(?:state|local)/)|(?:\S*/)?notes\.md)`;
const SCRATCH = String.raw`(?:["']?\$|${SCRATCH_FOLDER})`;
const WRITES_FILE = new RegExp(String.raw`(?:(?:^|[^-=>&\d])>{1,2}|\btee\s(?:\s*-a\s)?)\s*["']?(?!${SCRATCH})[\w./~-]+\.(?!log\b)[A-Za-z]`, 'm');
// The lookahead lets a call go whose last word is a scratch file. A variable is none here: `sed -i ... "$f"` in a loop edits the source.
const SED_IN_PLACE = new RegExp(String.raw`\bsed\s+(?:-\w+\s+)*(?:-\w*i|--in-place)(?![^\n;|&>]*\s${SCRATCH_FOLDER}\S*[ \t]*(?:$|[\n;|&]))`);
const EDITS_IN_PLACE = /\bperl\s+(?:-\w+\s+)*-(?![MI])\w*i|\bgit\s+(?:-C\s+\S+\s+)?(?:apply(?!\s+--(?:check|stat)\b)|commit|cherry-pick|mv|rm)\b|\bSet-Content\b|\bOut-File\b|\.write_text\(|writeFileSync\(|open\([^)]*["'][wa]\+?["']/;
const HEREDOC_BODY = /(<<-?[ \t]*(["']?)(\w{1,40})\2[^\n]*)\n[\s\S]*?\n[ \t]*\3\b/g;
const SEARCH = /\b(?:grep|rg)\s(?:'[^']*'|"[^"]*"|[^|;&\n'">])*/g;
const QUOTED = /'[^']*'|"[^"]*"/g;

const stateDir = () => process.env.AGENT_CLOCK_STATE_DIR || path.join(os.homedir(), '.claude', 'state');

// <session>.jsonl sits beside <session>/subagents/; workflow agents are in subagents/workflows/<run>/.
function findTranscript(sessionTranscript, agentId) {
  const name = `agent-${agentId}.jsonl`;
  if (path.basename(sessionTranscript) === name) return sessionTranscript;

  const subagents = path.join(sessionTranscript.replace(/\.jsonl$/, ''), 'subagents');
  const direct = path.join(subagents, name);
  if (fs.existsSync(direct)) return direct;

  const workflows = path.join(subagents, 'workflows');
  if (!fs.existsSync(workflows)) return null;

  return fs.readdirSync(workflows).map((run) => path.join(workflows, run, name)).find((file) => fs.existsSync(file)) ?? null;
}

// The text of a brief or of a caller's follow-up; null for tool results, summaries and harness notes.
function briefText(row) {
  const isFromCaller = !row.isMeta || row.origin?.kind === 'coordinator';
  if (row.type !== 'user' || row.isCompactSummary || !isFromCaller) return null;

  const content = row.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some((block) => block.type === 'tool_result')) return null;

  return content.map((block) => block.text ?? '').join('\n');
}

// 0 when the message gives no single total; a message without any estimate keeps the previous one.
function minutesOf(text, previous) {
  const match = text.match(ESTIMATE);
  if (!match) return previous;

  return SLICES.test(match[2]) ? 0 : Number(match[1]);
}

// Every message from the caller restarts the clock: better late than a stop against old work.
function lastBrief(file) {
  let brief = { start: 0, minutes: 0 };

  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"type":"user"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const text = briefText(row);
    const start = Date.parse(row.timestamp);
    if (text && start) brief = { start, minutes: minutesOf(text, brief.minutes) };
  }

  return brief.minutes > 0 ? brief : null;
}

// grug: a guess from the command text. A miss costs one needless or one missing line; ask git if that turns out to matter.
function isEdit({ name, input }) {
  if (EDIT_TOOLS.includes(name)) return !new RegExp(`^${SCRATCH}`).test(String(input?.file_path ?? input?.notebook_path ?? '').replaceAll('\\', '/'));
  const command = (typeof input?.command === 'string' ? input.command : '').slice(0, COMMAND_LIMIT).replace(SEARCH, '');
  if (SED_IN_PLACE.test(command) || EDITS_IN_PLACE.test(command)) return true;
  // A quoted text with a space is an awk or shell program, not the name of a file.
  const redirects = command.replace(HEREDOC_BODY, '$1').replace(QUOTED, (text) => (/\s/.test(text) ? '' : text));

  return WRITES_FILE.test(redirects);
}

function assistantMessages(text) {
  return text.split('\n').filter((line) => line.includes('"type":"assistant"')).flatMap((line) => {
    try { return [JSON.parse(line).message]; } catch { return []; }
  });
}

function tailOf(file) {
  const { size } = fs.statSync(file);
  const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length); } finally { fs.closeSync(fd); }

  return buffer.toString('utf8');
}

function contextTokens(transcript) {
  const usage = assistantMessages(tailOf(transcript)).findLast((message) => message?.usage)?.usage ?? {};

  return (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
}

// A plugin's agent is named `<plugin>:executor`.
function isExecutor(transcript) {
  return readState(transcript.replace(/\.jsonl$/, '.meta.json'))?.agentType?.split(':').at(-1) === 'executor';
}

// 'wait' until the limit is passed, then 'speak' or stay 'done': one look at the whole transcript in an agent's life.
function readingStep(transcript) {
  if (!isExecutor(transcript)) return 'done';
  if (contextTokens(transcript) < READ_LIMIT) return 'wait';
  const blocks = assistantMessages(fs.readFileSync(transcript, 'utf8')).flatMap((message) => message?.content ?? []);

  return blocks.some((block) => block.type === 'tool_use' && isEdit(block)) ? 'done' : 'speak';
}

// An error here must not silence the clock.
function safeReadingStep(transcript) {
  try { return readingStep(transcript); } catch { return 'done'; }
}

// Several shell calls of one message end at once, each with its own hook: only the first may speak.
function claimReading(dir, agentId) {
  try { fs.writeFileSync(path.join(dir, `agent-clock-${agentId}.reading.json`), '{}', { flag: 'wx' }); return true; } catch { return false; }
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function pruneOld(dir, now) {
  for (const name of fs.readdirSync(dir)) {
    if (!STATE_FILE.test(name)) continue;
    const file = path.join(dir, name);
    try { if (now - fs.statSync(file).mtimeMs > PRUNE_AGE_MS) fs.unlinkSync(file); } catch { /* another agent pruned it first */ }
  }
}

function notice({ minutes }, elapsed) {
  return `Clock: ${Math.floor(elapsed / MINUTE)} min since your brief, which expected ${minutes} min; the caller stops you at ${minutes * 2} min. `
    + 'If the rest will not fit, return PARTIAL: what is done, what is left.';
}

const READING_NOTICE = `Reading: about ${READ_LIMIT / 1000}k tokens of context and no file change seen yet. `
  + 'Write your notes, then start with the part you understand; read more when an edit needs it.';

// The clock's next state and its line, if one is due.
function clockStep(transcript, state, now) {
  const brief = lastBrief(transcript);
  if (!brief) return { state: { start: 0, told: 0, nextAt: now + NO_BRIEF_RECHECK_MS } };

  const budget = brief.minutes * MINUTE;
  const elapsed = now - brief.start;
  const told = state && brief.start <= state.start ? state.told : 0;
  const due = NOTICE_AT.filter((share) => elapsed >= share * budget).length;
  // All notices given: look again one estimate later, in case the caller sent new work.
  const nextAt = due < NOTICE_AT.length ? brief.start + NOTICE_AT[due] * budget : now + budget;

  return { state: { start: brief.start, told: Math.max(told, due), nextAt }, line: due > told ? notice(brief, elapsed) : null };
}

function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const { agent_id: agentId, transcript_path: sessionTranscript } = input;
  if (typeof agentId !== 'string' || !SAFE_ID.test(agentId) || !sessionTranscript) return;

  const now = Date.now();
  const dir = stateDir();
  const file = path.join(dir, `agent-clock-${agentId}.json`);
  const state = readState(file);
  // grug: the transcript is read for the clock only when an alarm is due, so a follow-up with a shorter
  // estimate is noticed at the old alarm; read every call if that turns out to matter.
  const isClockDue = !state || now >= state.nextAt;
  if (!isClockDue && state.reading === 'done') return;

  const transcript = findTranscript(sessionTranscript, agentId);
  if (!transcript) return;

  const reading = state?.reading === 'done' ? 'done' : safeReadingStep(transcript);
  if (!isClockDue && reading === 'wait') return;

  fs.mkdirSync(dir, { recursive: true });
  if (!state) pruneOld(dir, now);
  const clock = isClockDue ? clockStep(transcript, state, now) : { state };
  fs.writeFileSync(file, JSON.stringify({ ...clock.state, reading: reading === 'wait' ? 'wait' : 'done' }));
  const lines = [reading === 'speak' && claimReading(dir, agentId) ? READING_NOTICE : null, clock.line].filter(Boolean);
  if (lines.length === 0) return;

  const hookSpecificOutput = { hookEventName: 'PostToolUse', additionalContext: lines.join('\n') };
  process.stdout.write(JSON.stringify({ hookSpecificOutput }));
}

try { main(); } catch { /* a clock must never break a tool call */ }
