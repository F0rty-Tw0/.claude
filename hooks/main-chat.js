#!/usr/bin/env node
// SessionStart hook: puts MAIN-CHAT.md, the rules only the main chat can use, in the main chat's context.
// SessionStart doesn't fire for subagents, so they no longer carry that text. A resumed session still has it
// in its history, so settings.json leaves `resume` and `fork` out of the matcher.
//
// Usage: node main-chat.js <part>. Claude Code cuts one hook's context to a 2 KB preview above 10,000
// characters, so the text is split at "## " headings and settings.json runs one command per part.
//
// In a chat of this folder itself part 0 also names a problem log that waits for its clean-up.
const fs = require('fs');
const path = require('path');

const MAX = 9000;
const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'MAIN-CHAT.md');
const PROBLEM_LOG = path.join(ROOT, 'state', 'harness-problems.md');
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function splitParts(text) {
  const parts = [''];
  for (const section of text.split(/(?=\n## )/)) {
    if (parts[parts.length - 1].length + section.length > MAX) parts.push('');
    parts[parts.length - 1] += section;
  }

  return parts;
}

function printContext(text) {
  if (!text) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }));
}

function rulesPart(index) {
  try {
    return splitParts(fs.readFileSync(FILE, 'utf8'))[index];
  } catch (error) {
    // Say it once, in the chat: without these rules the layout and grant rules are gone and nothing else shows it.
    return index === 0 ? `The main chat rules did not load (${error.message}). Tell the user.` : '';
  }
}

// A missing log, no input or a broken one must not cost the chat its rules, so every error means no reminder.
function problemReminder() {
  try {
    // Not only for a terminal: asking this also keeps the read below from waiting on a pipe that nobody closes.
    // The price: input that comes late means no reminder.
    if (process.stdin.isTTY) return '';
    const { cwd } = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (fs.realpathSync(cwd) !== fs.realpathSync(ROOT)) return '';
    const dates = fs.readFileSync(PROBLEM_LOG, 'utf8').match(/^\d{4}-\d{2}-\d{2}(?= )/gm) ?? [];
    const [oldest] = dates.toSorted();
    if (!oldest || Date.now() - Date.parse(oldest) <= WEEK_MS) return '';

    return `\n\nThe problem log has ${dates.length} rows, the oldest from ${oldest}. Offer the user once to go through them with skill:wrap-up.`;
  } catch {
    return '';
  }
}

function contextPart(index) {
  return index === 0 ? rulesPart(0) + problemReminder() : rulesPart(index);
}

if (require.main === module) printContext(contextPart(Number(process.argv[2])));

module.exports = { MAX, printContext, splitParts };
