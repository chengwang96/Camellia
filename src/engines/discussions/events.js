'use strict';

const { pathToFileURL } = require('node:url');

function protocolArtifacts(tools = []) {
  return tools.filter(tool => tool.artifact).map(tool => ({
    artifactId: tool.artifact.sha256,
    name: tool.artifact.name,
    parts: [{ kind: 'file', file: { name: tool.artifact.name, mimeType: 'text/plain', uri: pathToFileURL(tool.artifact.path).href } }],
    metadata: { path: tool.artifact.path, sha256: tool.artifact.sha256, bytes: tool.artifact.bytes },
  }));
}

function protocolEnvelope(identity, type, extra = {}) {
  const event = { ...extra, ...identity, type, protocolVersion: 'camellia-discussion-events/1' };
  if (identity.deliveryId) event.runId = identity.deliveryId;
  if (identity.requestId) event.parentRunId = identity.requestId;
  if (identity.participantId) event.agentId = identity.participantId;
  if (identity.deliveryId) event.messageId = identity.deliveryId;
  if (type === 'started') { event.protocolEvent = 'TEXT_MESSAGE_START'; event.family = 'text'; }
  else if (type === 'answer') { event.protocolEvent = 'TEXT_MESSAGE_CONTENT'; event.family = 'text'; }
  else if (type === 'completed') { event.protocolEvent = 'TEXT_MESSAGE_END'; event.family = 'text'; }
  else if (['failed', 'cancelled', 'interrupted'].includes(type)) { event.protocolEvent = 'RUN_ERROR'; event.family = 'run'; }
  else if (type === 'phase') { event.protocolEvent = 'ACTIVITY_DELTA'; event.family = 'activity'; event.activityType = extra.phase || 'context'; }
  else if (type === 'tool') {
    const terminal = ['completed', 'failed', 'interrupted'].includes(extra.tool?.status);
    event.protocolEvent = terminal ? 'TOOL_CALL_RESULT' : 'TOOL_CALL_START';
    event.family = 'tool'; event.toolCallId = extra.tool?.id;
  } else if (type === 'summary') { event.protocolEvent = 'CUSTOM'; event.family = 'custom'; event.name = 'discussion.summary'; }
  else { event.protocolEvent = 'CUSTOM'; event.family = 'custom'; event.name = 'discussion.' + type; }
  if (extra.artifacts) event.artifacts = extra.artifacts;
  return event;
}

module.exports = { protocolEnvelope, protocolArtifacts };
