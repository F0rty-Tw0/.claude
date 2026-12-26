// Stops the Nx daemon that a finished request left in its worktree: it holds about 250 MB for 3 hours, and Nx starts a new
// one when needed. Only a help: any failure is silent, also on a system without /proc.
'use strict';

const { readdirSync, readFileSync, readlinkSync, realpathSync } = require('node:fs');

const NX_DAEMON = /\/nx\/(?:dist\/)?src\/daemon\/server\/start\.js(?:\0|$)/;

function isNxDaemonOf(pid, folder) {
  try {
    return NX_DAEMON.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8')) && readlinkSync(`/proc/${pid}/cwd`) === folder;
  } catch {
    return false; // it ended meanwhile, or belongs to another user
  }
}

function stopNxDaemon(worktree) {
  try {
    const folder = realpathSync(worktree);
    const pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name) && isNxDaemonOf(name, folder));

    for (const pid of pids) process.kill(Number(pid), 'SIGTERM');
  } catch {
    // The request is closed all the same.
  }
}

module.exports = { stopNxDaemon };
