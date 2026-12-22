'use strict';
// The singleton lock file (.worker.lock): one pid. Held by the worker, or by a
// standalone `archive.js --apply`, so the two never run at once.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const LOCK_PATH = path.join(__dirname, '.worker.lock');

const SCRIPTS = ['worker.js', 'archive.js'];

// The lock survives a panic or forced power off, and after a reboot its pid can
// belong to anything, so a live pid counts only if it is running our script:
// by this folder's full path, or by a relative one (`node worker.js`).
function isOurs(command) {
  return SCRIPTS.some((name) => command.includes(path.join(__dirname, name))) ||
    command.split(/\s+/).some((arg) => !arg.startsWith('/') && SCRIPTS.includes(path.basename(arg)));
}

function commandOf(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim();
  } catch (e) {
    return ''; // no such process
  }
}

// Pid of another live worker or archive run holding the lock, or 0.
function lockHolder(lockPath = LOCK_PATH) {
  let pid = 0;
  try {
    pid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
  } catch (e) {
    return 0; // no lock file
  }
  return pid > 0 && pid !== process.pid && isOurs(commandOf(pid)) ? pid : 0;
}

// Take the lock and drop it when this process exits.
function takeLock(lockPath = LOCK_PATH) {
  fs.writeFileSync(lockPath, String(process.pid));
  process.on('exit', () => {
    try {
      if (fs.readFileSync(lockPath, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lockPath);
    } catch (e) {
      // already gone
    }
  });
}

module.exports = { LOCK_PATH, lockHolder, takeLock };
