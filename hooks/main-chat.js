#!/usr/bin/env node
// SessionStart hook: puts MAIN-CHAT.md, the rules only the main chat can use, in the main chat's context.
// SessionStart doesn't fire for subagents, so they no longer carry that text. A resumed session still has it
// in its history, so settings.json leaves `resume` and `fork` out of the matcher.
//
// Usage: node main-chat.js <part>. Claude Code cuts one hook's context to a 2 KB preview above 10,000
// characters, so the text is split at "## " headings and settings.json runs one command per part.
const fs = require('fs');
const path = require('path');

const MAX = 9000;
const FILE = path.join(__dirname, '..', 'MAIN-CHAT.md');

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

if (require.main === module) printContext(rulesPart(Number(process.argv[2])));

module.exports = { MAX, printContext, splitParts };
