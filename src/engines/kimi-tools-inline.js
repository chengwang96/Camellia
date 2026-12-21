'use strict';

// Kimi's ACP server currently drops every optional MCP field when it converts
// caller-supplied servers to its internal config. Keep camellia_goals inline so
// the host's Goal and scheduled-task tools remain discoverable while the
// model's native dynamically_loaded_tools capability stays enabled.
function patchKimiToolsInline(source) {
  const anchor = `function acpMcpServersToConfigRecord(servers) {
\tif (servers === void 0 || servers.length === 0) return void 0;
\tconst out = {};
\tfor (const server of servers) {
\t\tif (!("type" in server)) {
\t\t\tout[server.name] = {
\t\t\t\ttransport: "stdio",
\t\t\t\tcommand: server.command,
\t\t\t\targs: server.args,
\t\t\t\tenv: namedPairsToRecord(server.env),
\t\t\t\tenvironment_id: "local"
\t\t\t};
\t\t\tcontinue;
\t\t}`;
  const replacement = `function acpMcpServersToConfigRecord(servers) {
\tif (servers === void 0 || servers.length === 0) return void 0;
\tconst out = {};
\tfor (const server of servers) {
\t\tif (!("type" in server)) {
\t\t\tout[server.name] = {
\t\t\t\ttransport: "stdio",
\t\t\t\tcommand: server.command,
\t\t\t\targs: server.args,
\t\t\t\tenv: namedPairsToRecord(server.env),
\t\t\t\tenvironment_id: "local",
\t\t\t\t...(server.name === "camellia_goals" ? { deferred: false } : {})
\t\t\t};
\t\t\tcontinue;
\t\t}`;
  if (source.includes('server.name === "camellia_goals" ? { deferred: false }')) return source;
  if (source.split(anchor).length !== 2) return null;
  return source.replace(anchor, replacement);
}

module.exports = { patchKimiToolsInline };
