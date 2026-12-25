'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { maintainPluginCaches, OPERATION } = require('../src/main/plugin-cache-maintenance');
const rename = fs.renameSync;
fs.renameSync = (source, target) => {
  const committed = process.argv[3] === 'committed' && path.basename(target) === OPERATION
    && JSON.parse(fs.readFileSync(source, 'utf8')).stage === 'linked';
  const result = rename(source, target);
  if (committed) process.exit(73);
  return result;
};
maintainPluginCaches(process.argv[2], { apply: true, onStep(step) { if (step === process.argv[3]) process.exit(73); } });
process.exit(1);
