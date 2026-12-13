// Per-session record of the paths read-hint already named, so each agent hears it once per file.
// Every filesystem error fails open: the caller hints as if the path were unseen.
const fs = require('fs');
const os = require('os');
const path = require('path');

const SAFE_ID = /^[\w-]+$/;
const STATE_FILE = /^read-hint-.*\.json(\.\d+\.tmp)?$/;
const PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// null: the file exists but cannot be trusted, so nothing is recorded.
function readSeen(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { return error.code === 'ENOENT' ? { seen: [], isNew: true } : null; }
  let seen;
  try { seen = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(seen)) return null;

  return { seen, isNew: false };
}

function pruneOld(dir, now) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!STATE_FILE.test(name)) continue;
    const file = path.join(dir, name);
    try { if (now - fs.statSync(file).mtimeMs > PRUNE_AGE_MS) fs.unlinkSync(file); } catch { /* another session pruned it first */ }
  }
}

function takeUnseen(keys, {
  sessionId,
  dir = process.env.READ_HINT_STATE_DIR || path.join(os.homedir(), '.claude', 'state'),
  now = Date.now(),
} = {}) {
  const isSafeId = typeof sessionId === 'string' && SAFE_ID.test(sessionId);
  if (!isSafeId) return keys;
  const file = path.join(dir, `read-hint-${sessionId}.json`);
  const state = readSeen(file);
  if (state === null) return keys;
  const seen = new Set(state.seen);
  const fresh = [...new Set(keys)].filter((key) => !seen.has(key));
  if (!fresh.length) return fresh;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (state.isNew) pruneOld(dir, now);
    fs.writeFileSync(tmp, JSON.stringify([...state.seen, ...fresh]));
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* never written */ }
  }

  return fresh;
}

module.exports = { takeUnseen };
