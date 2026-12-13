#!/usr/bin/env node
// PreToolUse hint: a Bash cat/sed/head/tail is not a Read, so Edit/Write still
// fail on that file. Never blocks; prints additionalContext only after a read of
// an editable-looking file, once per agent and path in a session.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { takeUnseen } = require('./read-hint-state');

const READERS = new Set(['cat', 'sed', 'head', 'tail', 'bat', 'nl', 'less']);
const WRAPPERS = new Set(['rtk', 'sudo']);
const MAX_NAMED = 3;
const SHELL_EXPANSION = /[$`*?[]/;
const NOT_SOURCE = /\.(log|out|output|err|jsonl|ndjson|csv|tsv|lock|gz|zip|png|jpe?g|pdf)$|\.log\.\d+$/i;
const SYSTEM_ROOTS = ['/proc', '/sys', '/dev', '/var/log', '/tmp'];
const HOME_SKIPS = ['.cache', '.claude/projects', '.claude/shell-snapshots'];
const VALUE_FLAGS = {
  sed: /^(-[a-zA-Z]*[ef]|--expression|--file)$/,
  head: /^(-[a-zA-Z]*[nc]|--lines|--bytes)$/,
  tail: /^(-[a-zA-Z]*[nc]|--lines|--bytes)$/,
};

// A `<<-` body may indent its end marker with tabs; a plain `<<` body may not.
const stripHeredocBodies = (cmd) => cmd
  .replace(/(<<\s*(['"]?)(\w+)\2[^\n]*)\n[\s\S]*?\n\3(?=\n|$)/g, '$1')
  .replace(/(<<-\s*(['"]?)(\w+)\2[^\n]*)\n[\s\S]*?\n\t*\3(?=\n|$)/g, '$1');

// Quote-aware split into segments of words; `redirect` marks stdout sent to a file.
// A redirect target is dropped, except a stdin file, which stays as an operand.
function segments(cmd) {
  const result = [];
  let current = { words: [], redirect: false };
  let word = null;
  let quote = '';
  let dropNext = false;
  const endWord = () => {
    if (word === null) return;
    if (dropNext) dropNext = false;
    else current.words.push(word);
    word = null;
  };
  const endSegment = () => { endWord(); dropNext = false; result.push(current); current = { words: [], redirect: false }; };

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; word ??= ''; continue; }
    if (ch === '\\' && i + 1 < cmd.length) { word = (word ?? '') + cmd[i + 1]; i += 1; continue; }
    if (ch === '#' && word === null) { const end = cmd.indexOf('\n', i); i = (end === -1 ? cmd.length : end) - 1; continue; }
    if (ch === '&' && cmd[i + 1] === '>') { endWord(); current.redirect = true; dropNext = true; i += cmd[i + 2] === '>' ? 2 : 1; continue; }
    if (ch === '>' || ch === '<') {
      const fd = /^\d+$/.test(word ?? '') ? word : null;
      if (fd === null) endWord();
      else word = null;
      const op = cmd.slice(i).match(/^(<<<|<<-?|<>|<&|>>|>&|>\||<|>)/)[0];
      i += op.length - 1;
      // `>&2` duplicates a descriptor; `>& file` is bash's spelling of `&> file`.
      const dup = op === '>&' && /^\s*(\d+|-)(?=$|[\s;&|<>)])/.test(cmd.slice(i + 1));
      if (op[0] === '>' && !dup && (fd ?? '1') === '1') current.redirect = true;
      dropNext = op !== '<' || (fd ?? '0') !== '0';
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') { endSegment(); i += 1; continue; }
    if (ch === '|' && cmd[i + 1] === '|') { endSegment(); i += 1; continue; }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') { endSegment(); continue; }
    if (/\s/.test(ch)) { endWord(); continue; }
    word = (word ?? '') + ch;
  }
  endSegment();

  return result;
}

function operands(words) {
  const [name, ...args] = words;
  const scriptFlag = name === 'sed' && args.some((a) => /^-[a-zA-Z]*[ef]|^--(expression|file)/.test(a));
  let skipScript = name === 'sed' && !scriptFlag;
  let skipValue = false;
  const files = [];
  for (const arg of args) {
    if (skipValue) { skipValue = false; continue; }
    if (VALUE_FLAGS[name]?.test(arg)) { skipValue = true; continue; }
    if (arg === '-' || /^-\d*$/.test(arg) || /^\d+$/.test(arg)) continue;
    if (arg.startsWith('-')) continue;
    if (skipScript) { skipScript = false; continue; }
    files.push(arg);
  }

  return files;
}

// A command substitution splits into words that are not paths (`claude))`,
// `rev-parse`): no targets at all.
function readTargets(cmd) {
  const found = [];
  const stripped = stripHeredocBodies(cmd);
  if (stripped.includes('$(') || stripped.includes('`')) return [];
  for (const { words, redirect } of segments(stripped)) {
    const rest = [...words];
    while (rest.length && (/^\w+=/.test(rest[0]) || WRAPPERS.has(rest[0]))) {
      if (rest.shift() === 'rtk' && rest[0] === 'proxy') rest.shift();
    }
    const inPlace = rest[0] === 'sed' && rest.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'));
    if (!READERS.has(rest[0]) || redirect || inPlace) continue;
    for (const file of operands(rest)) found.push(file);
  }

  return [...new Set(found)];
}

const expandHome = (target, home) => (target.startsWith('~/') ? path.join(home, target.slice(2)) : target);

// Only a file an agent may edit next is worth a hint: no globs or expansions,
// no logs or binary output, nothing under system, temp, cache or transcript dirs.
// Relative targets are judged by name only.
function eligible(target, { home, tmp }) {
  if (SHELL_EXPANSION.test(target)) return false;
  if (NOT_SOURCE.test(path.basename(target))) return false;
  const expanded = expandHome(target, home);
  if (!path.isAbsolute(expanded)) return true;
  const skippedRoots = [...SYSTEM_ROOTS, tmp, ...HOME_SKIPS.map((dir) => path.join(home, dir))].map((root) => path.join(root, '/'));

  return !skippedRoots.some((root) => expanded.startsWith(root));
}

function main() {
  let input;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  const cmd = input?.tool_input?.command;
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const agent = typeof input?.agent_id === 'string' && input.agent_id ? input.agent_id : 'main';
  const home = os.homedir();
  const isEligible = (target) => eligible(target, { cwd, home, tmp: os.tmpdir() });
  const keyOf = (target) => `${agent}\t${path.resolve(cwd, expandHome(target, home))}`;
  const candidates = typeof cmd === 'string' ? readTargets(cmd).filter(isEligible) : [];
  if (!candidates.length) return;
  const unseen = new Set(takeUnseen(candidates.map(keyOf), { sessionId: input.session_id }));
  const targets = candidates.filter((target) => unseen.has(keyOf(target)));
  if (!targets.length) return;
  const named = targets.slice(0, MAX_NAMED).join(', ');
  const additionalContext = `Bash read of ${named} does not count as a Read. Before Edit/Write on a file, open it with the Read tool (offset/limit for a slice).`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }) + '\n');
}

if (require.main === module) main();
module.exports = { readTargets, eligible };
