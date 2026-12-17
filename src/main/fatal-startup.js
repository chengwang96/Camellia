'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Startup can fail before the in-app log exists: profile recovery, migration
// locking or an unreadable package all run first. A native error box would
// interrupt an unattended or background start, so leave the reason in a
// synchronous file that survives app.exit and keep stderr as the visible copy.
function writeFatalStartup(app, message, { timestamp = new Date() } = {}) {
  let file = '';
  try {
    const directory = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(directory, { recursive: true });
    file = path.join(directory, 'fatal-startup.log');
    fs.writeFileSync(file, `[${timestamp.toISOString()}] ${message.trimEnd()}\n`, { flag: 'a' });
  } catch {
    file = '';
  }
  return file;
}

module.exports = { writeFatalStartup };
