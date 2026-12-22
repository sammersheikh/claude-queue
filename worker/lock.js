'use strict';
// The singleton lock file (.worker.lock): one pid. Held by the worker, or by a
// standalone `archive.js --apply`, so the two never run at once.
const fs = require('fs');
const path = require('path');

const LOCK_PATH = path.join(__dirname, '.worker.lock');

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Pid of another live process holding the lock, or 0.
function lockHolder(lockPath = LOCK_PATH) {
  let pid = 0;
  try {
    pid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
  } catch (e) {
    return 0; // no lock file
  }
  return pid && pid !== process.pid && isAlive(pid) ? pid : 0;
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

module.exports = { LOCK_PATH, isAlive, lockHolder, takeLock };
