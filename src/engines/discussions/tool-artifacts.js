'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { UUID } = require('./schema');

const INLINE_LIMIT = 24 * 1024;
const PREVIEW_LIMIT = 4000;

function offloadToolOutput(cwd, deliveryId, toolId, value) {
  const output = String(value ?? '');
  if (Buffer.byteLength(output) <= INLINE_LIMIT) return { output, artifact: null };
  if (!path.isAbsolute(cwd) || !UUID.test(deliveryId)) throw new Error('Invalid tool output destination');
  const sha256 = createHash('sha256').update(output).digest('hex');
  const safeTool = String(toolId || 'output').replace(/[^a-z0-9._-]/gi, '_').slice(0, 80) || 'output';
  const directory = path.join(cwd, '.camellia', 'artifacts', deliveryId);
  fs.mkdirSync(directory, { recursive: true });
  const real = fs.realpathSync(directory);
  if (real !== path.join(fs.realpathSync(cwd), '.camellia', 'artifacts', deliveryId)
    || fs.lstatSync(directory).isSymbolicLink()) throw new Error('Invalid tool output directory');
  const file = path.join(directory, safeTool + '-' + sha256.slice(0, 16) + '.txt');
  if (!fs.existsSync(file)) fs.writeFileSync(file, output, { flag: 'wx', mode: 0o600 });
  const data = fs.readFileSync(file, 'utf8');
  if (data !== output || fs.lstatSync(file).nlink !== 1) throw new Error('Tool output artifact changed');
  return {
    output: 'Full output saved to ' + JSON.stringify(file) + '\n\nPreview:\n' + output.slice(0, PREVIEW_LIMIT),
    artifact: { path: file, name: path.basename(file), sha256, bytes: Buffer.byteLength(output) },
  };
}

module.exports = { offloadToolOutput, INLINE_LIMIT, PREVIEW_LIMIT };
