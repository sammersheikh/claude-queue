'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { rotateLog } = require('./logRotate');

function logFile(text) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rotate-')), 'worker.log');
  fs.writeFileSync(file, text);
  return { file, old: file.replace('worker.log', 'worker.1.log'), fd: fs.openSync(file, 'a') };
}

test('a log over the limit is copied aside and emptied, and writing carries on', () => {
  const { file, old, fd } = logFile('0123456789');
  assert.equal(rotateLog(file, 5, fd), true);
  assert.equal(fs.readFileSync(old, 'utf8'), '0123456789');
  fs.writeSync(fd, 'next');
  assert.equal(fs.readFileSync(file, 'utf8'), 'next');
});

test('a small log, a missing one, or output that goes elsewhere is left alone', () => {
  const { file, old, fd } = logFile('0123456789');
  assert.equal(rotateLog(file, 100, fd), false);
  assert.equal(rotateLog(`${file}.nope`, 1, fd), false);
  assert.equal(rotateLog(file, 1, logFile('x').fd), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '0123456789');
  assert.equal(fs.existsSync(old), false);
});
