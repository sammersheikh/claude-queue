'use strict';
const fs = require('fs');

// Keeps the log launchd writes from growing without bound. The process does not
// own that file, so it is copied aside (to <name>.1.log, one old copy) and
// emptied through our own stdout, which keeps appending to it. Does nothing
// unless fd really is that file: a run in a terminal leaves the log alone.
function rotateLog(file, maxBytes, fd = 1) {
  let onDisk;
  try {
    onDisk = fs.statSync(file);
  } catch (_) {
    return false;
  }
  const out = fs.fstatSync(fd);
  if (out.dev !== onDisk.dev || out.ino !== onDisk.ino || onDisk.size <= maxBytes) return false;
  fs.copyFileSync(file, `${file.replace(/\.log$/, '')}.1.log`);
  fs.ftruncateSync(fd, 0);
  return true;
}

module.exports = { rotateLog };
