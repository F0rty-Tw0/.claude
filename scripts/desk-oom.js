// Asks systemd-oomd to kill the scope of the Claude daemon last. All workers of the desk live in that scope, so one kill there
// ends them all. It is a preference, not a limit, and only a help: any failure is silent, also on a system without systemd.
// Tests set DESK_ROSTER (the file that names the daemon's process) and DESK_SYSTEMCTL (a program run in place of systemctl).
'use strict';

const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

const SYSTEMCTL_TIMEOUT_MS = 5000;

function readDaemonPid() {
  const path = process.env.DESK_ROSTER || join(homedir(), '.claude', 'daemon', 'roster.json');
  const { supervisorPid } = JSON.parse(readFileSync(path, 'utf8'));

  return Number.isInteger(supervisorPid) ? supervisorPid : undefined;
}

// The roster can be stale, and its process id may belong to another program by now.
function isDaemon(pid) {
  const commandLine = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ');

  return commandLine.includes('daemon run');
}

// Returns undefined when the process is in no scope of its own, such as one in a service.
function readScope(pid) {
  const unit = readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().split('/').at(-1);

  return unit.endsWith('.scope') ? unit : undefined;
}

function spareDaemon() {
  try {
    const pid = readDaemonPid();

    if (!pid || !isDaemon(pid)) return;

    const scope = readScope(pid);

    if (!scope) return;

    // On a running scope systemd only stores the preference. A cgroup limit in the same call makes it write the mark that
    // systemd-oomd reads (user.oomd_avoid); MemoryLow=0 is the default, so it changes nothing else.
    const args = ['--user', 'set-property', '--runtime', scope, 'ManagedOOMPreference=avoid', 'MemoryLow=0'];

    const options = { stdio: 'ignore', timeout: SYSTEMCTL_TIMEOUT_MS, killSignal: 'SIGKILL' };

    spawnSync(process.env.DESK_SYSTEMCTL || 'systemctl', args, options);
  } catch {
    // The request runs all the same.
  }
}

module.exports = { spareDaemon };
