'use strict';

const OPEN = new Set(['queued', 'preparing', 'running', 'stopping']);
const RETRYABLE = new Set(['failed', 'cancelled', 'interrupted']);

function requestFor(state, delivery) {
  return state.requests.find(request => request.id === delivery?.requestId) || null;
}

function unresolvedSerialPredecessors(state, delivery) {
  const request = requestFor(state, delivery);
  if (!request || request.mode !== 'serial') return [];
  const index = request.deliveryIds.indexOf(delivery.id);
  if (index <= 0) return [];
  const deliveries = state.deliveryById || new Map(state.deliveries.map(row => [row.id, row]));
  return request.deliveryIds.slice(0, index).map(id => deliveries.get(id)).filter(Boolean)
    .filter(row => row.status !== 'completed' && !row.serialResolution);
}

function serialBlocked(state, delivery) {
  return unresolvedSerialPredecessors(state, delivery).length > 0;
}

function recoverySession(participant) {
  return participant?.retiredSessions?.find(session => session.recoveryRequired) || null;
}

// The persisted delivery field was removed for v1 reader compatibility, so
// classify a pre-launch interruption from the retired session and its order.
function recoveryState(state, delivery, participant) {
  if (!delivery || delivery.status !== 'interrupted') return { recovery: null, recoveryRequired: false };
  const session = participant?.retiredSessions?.find(row => row.reason === 'interrupted'
    && row.runtimeId === delivery.runtimeId && row.generation === delivery.generation);
  const current = participant?.retiredSessions?.find(row => row.recoveryRequired);
  if (!session && !current) return { recovery: null, recoveryRequired: false };
  // The retired session is the durable source of truth for whether a native
  // child may exist. A missing input plan alone is not proof of no launch.
  if ((session && session.recoveryRequired) || (!session && current)) {
    return { recovery: 'native', recoveryRequired: true };
  }
  return { recovery: 'prelaunch', recoveryRequired: false };
}

function interruptionFor(state, participantId) {
  for (const delivery of state.deliveries) {
    if (delivery.participantId !== participantId || delivery.status !== 'interrupted') continue;
    if (delivery.runtimeId === undefined || delivery.generation === null) continue;
    return delivery;
  }
  return null;
}

function blockedDelivery(state, delivery, context = {}) {
  const participant = state.participants.find(row => row.id === delivery.participantId);
  if (!participant || participant.removed) return { reason: 'member-removed', blockedBy: null };
  if (participant.removalPending) return { reason: 'member-removing', blockedBy: null };
  if (recoverySession(participant)) {
    const interrupted = interruptionFor(state, participant.id);
    return { reason: 'recovery-required', blockedBy: interrupted?.id || null };
  }
  if (context.verifying?.has(participant.id)) return { reason: 'verifying', blockedBy: null };
  if (delivery.status === 'stopping' || state.stopPending) return { reason: 'draining', blockedBy: null };
  if (context.approvals?.some(row => row.deliveryId === delivery.id)) return { reason: 'approval', blockedBy: delivery.id };
  const request = context.requestById?.get(delivery.requestId) || requestFor(state, delivery);
  const predecessors = context.unresolved?.(request, delivery) || unresolvedSerialPredecessors(state, delivery);
  if (predecessors.length) return { reason: 'serial-predecessor', blockedBy: predecessors[0].id,
    blockedByParticipantId: predecessors[0].participantId };
  if (context.workspaceBusy) return { reason: 'workspace-busy', blockedBy: context.workspaceDeliveryId || null };
  if (delivery.status === 'queued') return { reason: 'queued', blockedBy: null };
  return { reason: null, blockedBy: null };
}

function allowedActions(state, delivery, context = {}) {
  if (!OPEN.has(delivery.status) && !RETRYABLE.has(delivery.status)) return [];
  if (delivery.status === 'completed') return [];
  if (RETRYABLE.has(delivery.status)) {
    if (delivery.serialResolution) return [];
    if (delivery.status === 'interrupted' && recoverySession(state.participants.find(p => p.id === delivery.participantId)))
      return ['recover'];
    const actions = ['retry'];
    if (requestFor(state, delivery)?.mode === 'serial') actions.push('skip');
    return actions;
  }
  return delivery.status === 'stopping' ? [] : ['stop'];
}

function controlDeliveries(state) {
  const ids = new Set();
  const addRequest = request => {
    if (!request) return;
    for (const id of request.deliveryIds) ids.add(id);
  };
  for (const delivery of state.deliveries) if (OPEN.has(delivery.status)) addRequest(requestFor(state, delivery));
  // A queued successor whose request is not in the visible page still needs
  // its first unresolved predecessor and compact request metadata.
  for (const delivery of state.deliveries) {
    if (!OPEN.has(delivery.status) && !(RETRYABLE.has(delivery.status) && !delivery.serialResolution)) continue;
    const request = requestFor(state, delivery);
    if (request && request.deliveryIds.some(id => {
      const row = state.deliveries.find(candidate => candidate.id === id);
      return row && OPEN.has(row.status) && serialBlocked(state, row);
    })) addRequest(request);
  }
  // Restart recovery is terminal, not OPEN. A page that starts after the
  // interruption must still carry the exact interrupted delivery, otherwise
  // the phone sees recoveryRequired on the member but no action/request to
  // resolve it.
  for (const participant of state.participants) {
    if (participant.removed) continue;
    const session = participant.retiredSessions.find(row => row.recoveryRequired);
    if (!session) continue;
    for (const delivery of state.deliveries) {
      if (delivery.participantId !== participant.id || delivery.status !== 'interrupted') continue;
      if (delivery.runtimeId !== session.runtimeId || delivery.generation !== session.generation) continue;
      ids.add(delivery.id);
      addRequest(requestFor(state, delivery));
    }
  }
  return ids;
}

module.exports = {
  OPEN,
  RETRYABLE,
  requestFor,
  unresolvedSerialPredecessors,
  serialBlocked,
  recoverySession,
  recoveryState,
  interruptionFor,
  blockedDelivery,
  allowedActions,
  controlDeliveries,
};
