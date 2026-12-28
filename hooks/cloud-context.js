#!/usr/bin/env node
// SessionStart hook (plugin): injects the always-on rules into cloud sessions only.
// Locally ~/.claude/CLAUDE.md already @-imports these and main-chat.js adds MAIN-CHAT.md, so injecting again
// would duplicate them.
//
// Usage: node cloud-context.js <part>, one hook per part (see main-chat.js for the split).
const fs = require('fs');
const path = require('path');
const { printContext, splitParts } = require('./main-chat.js');

const FILES = ['AGENTS.md', 'MAIN-CHAT.md', 'skills/grug/SKILL.md'];

function cloudParts() {
  const root = path.join(__dirname, '..');
  const text = FILES
    .map((file) => {
      try {
        return fs.readFileSync(path.join(root, file), 'utf8');
      } catch {
        return ''; // ponytail: a missing file just drops that section, no reason to fail the session
      }
    })
    .join('\n\n');

  return splitParts(text);
}

// ponytail: hooks.json runs a fixed number of parts; main-chat.test.mjs fails when the rules outgrow it
if (require.main === module && process.env.CLAUDE_CODE_REMOTE === 'true') printContext(cloudParts()[Number(process.argv[2])]);

module.exports = { cloudParts };
