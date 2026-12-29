'use strict';

const discussionReferenceSources = new Set();
window.CamelliaDiscussions = {
references() {
  const snapshots = [...discussionReferenceSources].map(read => read());
  return { references: snapshots.map(snapshot => snapshot.references), active: snapshots.some(snapshot => snapshot.active) };
},
create({ root = document, embedded = false, onChange = () => {}, onRename } = {}) {
const $ = id => root.getElementById(id);
const body = embedded ? root.querySelector('.discussion-workbench') : document.body;
const isVisible = () => !embedded || !root.host.hidden;
const desktop = window.dshDesktop;
const t = text => window.CamelliaI18n.t(text);
const shortcutBindings = window.CamelliaShortcuts?.watchBindings(desktop);
const navigation = window.CamelliaWorkbenchNavigation;
$('discussionNavigation').replaceChildren(navigation.section({ key: 'discussions', title: 'Agent discussions (beta)', content: $('groupList'), add: newGroup, addId: 'newGroup' }));
let conversationNavigation, navigationRequest = 0, pendingNavigationIntent, navigating = false;
let groups = [], group = null, bindings = [], runtimeOptions = [], selected = new Set(), loading = 0, refreshTimer, partialTimer, draftTimer;
let replyTarget = null;
const pendingSends = new Set(), sendErrors = new Map(), intentPrefix = 'camellia:discussion:intent:';
const isSending = () => pendingSends.has(group?.id);
// Snapshots and events use two clocks. A newer revision is authoritative; at
// the same revision, only a strictly older event sequence is stale. Requiring
// both clocks to be older let a same-revision event snapshot be discarded.
const snapshotIsStale = (current, incoming) => incoming.revision < current.revision
  || incoming.revision === current.revision && (incoming.eventSeq || 0) < (current.eventSeq || 0);
const verifyingMembers = new Set();
const verificationErrors = new Map();
let verifyingBinding = null;
let installingRuntime = null, runtimeRefreshTimer;
const harnessLabels = new Map([...$('engine').options].map(option => [option.value, option.textContent]));
let selectedProvider = '';
let identityTarget = null, identitySaving = false, identityReturnFocus = null;
let attachments = [];
let composerEditor = null;
const attachmentReferences = window.CamelliaAttachmentReferences;
const drafts = new Map(), failures = new Map();
const selectedGroupKey = 'camellia:discussion:selected';
const draftPrefix = 'camellia:discussion:draft:';
const messageNodes = new Map(), partialStreams = new Map();
let latestScrollFrame = null;
let followingOutput = true, scrollInteracting = false, scrollIntentUntil = 0, lastScrollTop = 0;
let groupMenu = null, renamingId = null, deleteTarget = null;
const openStatuses = new Set(['queued', 'preparing', 'running', 'stopping']);
const stateLabels = { queued: 'Waiting', verifying: 'Waiting for connection check', preparing: 'Preparing context', context: 'Preparing context', running: 'Replying', stopping: 'Stopping',
  failed: 'Response failed', cancelled: 'Stopped', interrupted: 'Interrupted', completed: 'Finished', summary: 'Preparing context', approval: 'Waiting for your input' };
const blockedLabels = { 'serial-predecessor': 'Waiting for the previous member', 'workspace-busy': 'Waiting for the shared workspace',
  verifying: 'Waiting for connection check', 'recovery-required': 'Checking interrupted activity', draining: 'Finishing the stop',
  approval: 'Waiting for your input', 'member-removing': 'Member is being removed', 'member-removed': 'Member was removed' };
const rich = window.CamelliaDiscussionRich.create({ root, isVisible, getGroup: () => group, call, mutate: (action, payload) => mutate(action, payload, true),
  getAttachments: () => attachments, setAttachments: value => { attachments = value; }, changed: () => { rememberDraft(true); resizeComposer(); }, error,
  onComposerChanged: () => composerEditor?.sync(true), insertAttachments: files => insertAttachmentReferences(files) });
composerEditor = window.CamelliaAttachmentEditor.create($('message'), {
  files: () => attachments,
  setFiles: next => { attachments = next; },
  restoreFiles: next => { attachments = next; },
  importFiles: (paths, apply) => rich.importFiles(paths, group?.id, apply).catch(error),
  preview: path => void rich.previewPath(path),
  select: number => previewAttachment(number),
  removeComposerAttachments,
});
composerEditor.surface.addEventListener('paste', rich.handlePaste);
function previewAttachment(number) {
  const file = attachmentReferences.numbered(attachments).find(item => item.number === Number(number))?.file;
  if (file?.path) void rich.previewPath(file.path);
}
function normalizeAttachments(files, before = files) {
  const list = Array.isArray(files) ? files : [];
  const items = attachmentReferences.numbered(list);
  if (items.some(({ number }, index) => number !== index + 1)) $('message').value = attachmentReferences.rebase($('message').value, before, list);
  return items.map(({ file }, index) => ({ ...file,
    attachmentId: file.attachmentId || file.id || crypto.randomUUID(), attachmentNumber: index + 1 }));
}
function insertAttachmentReferences(files) {
  const input = $('message');
  const added = (files || []).map((file, index) => ({ ...file,
    attachmentId: file.attachmentId || file.id || crypto.randomUUID(), attachmentNumber: attachments.length + index + 1 }));
  const text = added.map(file => attachmentReferences.promptReference(file.attachmentNumber)).join('');
  if (text) {
    const from = Number.isInteger(input.selectionStart) ? input.selectionStart : input.value.length;
    const to = Number.isInteger(input.selectionEnd) ? input.selectionEnd : from;
    input.setRangeText(text, from, to, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return added;
}
$('replyTargetClear').onclick = () => { replyTarget = null; renderReplyTarget(); $('message').focus(); };
function removeComposerAttachments(numbers, removeText = false) {
  const indexes = [...new Set(numbers.map(Number))].map(number => number - 1)
    .filter(index => index >= 0 && index < attachments.length);
  if (!indexes.length) return;
  const before = attachments;
  const next = before.filter((_, index) => !indexes.includes(index));
  const input = $('message');
  input.value = removeText ? '' : attachmentReferences.rebase(input.value, before, next);
  attachments = next.map((file, index) => ({ ...file,
    attachmentId: file.attachmentId || file.id || crypto.randomUUID(), attachmentNumber: index + 1 }));
  rememberDraft(true);
  render();
}
const cleanupReferences = () => ({ references: [attachments, [...drafts.values()]], active: pendingSends.size > 0 || rich.uploading || navigating });
discussionReferenceSources.add(cleanupReferences);
let cleanupReferenceIdentity = '';
function node(tag, className, text) { const value = document.createElement(tag); if (className) value.className = className; if (text !== undefined) value.textContent = text; return value; }
function button(text, action, className = 'btn-secondary') {
  const value = node('button', className, text); value.type = 'button';
  value.onclick = async () => { value.disabled = true; try { await action(); } catch (err) { error(err); } finally { if (value.isConnected) value.disabled = false; } };
  return value;
}
function error(error) { $('noticeText').textContent = error?.message || String(error); $('notice').hidden = false; }
function tokenCount(usage) {
  if (!usage) return 0;
  return ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
    .reduce((sum, key) => sum + (Number(usage[key]) || 0), 0);
}
function compactTokens(value) {
  return value >= 1e6 ? (value / 1e6).toFixed(1) + 'M'
    : value >= 1e3 ? (value / 1e3).toFixed(1) + 'K' : String(value);
}
function renderDiscussionMetrics() {
  const deliveries = (group?.deliveries || []).filter(d => d.status !== 'cancelled');
  const total = deliveries.reduce((sum, d) => sum + tokenCount(d.usage), 0);
  const output = deliveries.reduce((sum, d) => sum + (Number(d.usage?.output_tokens) || 0), 0);
  const elapsed = deliveries.reduce((sum, d) => sum + (Number(d.usage?.duration_ms) || 0), 0);
  const active = deliveries.filter(d => openStatuses.has(d.status));
  const speed = $('discussionSpeed'), tokens = $('discussionTokens'), ring = $('discussionCtxRing');
  const rate = output > 0 && elapsed > 0 ? output / (elapsed / 1000) : 0;
  speed.hidden = !(active.length && rate > 0);
  if (!speed.hidden) $('discussionSpeedText').textContent = (rate >= 100 ? rate.toFixed(0) : rate.toFixed(1)) + ' tok/s';
  tokens.hidden = !(total > 0);
  if (total > 0) $('discussionTokensText').textContent = compactTokens(total) + ' tok';
  const latest = [...deliveries].reverse().find(d => d.usage && d.usage.context_window > 0
    && Number(d.usage.input_tokens || 0) + Number(d.usage.cache_read_input_tokens || 0) + Number(d.usage.cache_creation_input_tokens || 0) > 0);
  const used = latest ? Number(latest.usage.input_tokens || 0) + Number(latest.usage.cache_read_input_tokens || 0)
    + Number(latest.usage.cache_creation_input_tokens || 0) : 0;
  ring.hidden = !(latest && used > 0);
  if (!ring.hidden) {
    const pct = Math.min(100, Math.round(used / latest.usage.context_window * 100));
    $('discussionCtxLabel').textContent = pct + '%';
    $('discussionCtxFill').style.strokeDasharray = (97.39 * pct / 100) + ' 97.39';
    ring.dataset.tip = t('Context used: {0} / {1} tokens ({2}%)')
      .replace('{0}', compactTokens(used)).replace('{1}', compactTokens(latest.usage.context_window)).replace('{2}', String(pct));
    ring.setAttribute('aria-label', `Context usage: ${pct}%`);
  }
}
function saveIntent(id, value) {
  try { localStorage.setItem(intentPrefix + id, JSON.stringify({ ...value, at: Date.now() })); }
  catch { /* local recovery is optional; the host stays authoritative */ }
}
function readIntent(id) {
  try { const value = JSON.parse(localStorage.getItem(intentPrefix + id)); return value && typeof value === 'object' ? value : null; }
  catch { return null; }
}
function clearIntent(id) { try { localStorage.removeItem(intentPrefix + id); } catch { /* optional */ } }
function requestKey(source, requestId) {
  return Boolean(source?.requests.some(request => request.id === requestId))
    || Boolean(source?.messages.some(message => message.requestId === requestId));
}
function clearNotice() { $('noticeText').textContent = ''; $('notice').hidden = true; }
$('dismissNotice').onclick = () => { sendErrors.delete(group?.id); clearNotice(); };
function icon(path, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true'); if (className) svg.setAttribute('class', className);
  const line = document.createElementNS('http://www.w3.org/2000/svg', 'path'); line.setAttribute('d', path); svg.append(line); return svg;
}
function avatar(engine, className = '') {
  const mark = node('span', 'engine-mark ' + className), image = node('img');
  mark.dataset.engine = engine; mark.setAttribute('aria-hidden', 'true'); image.alt = '';
  image.src = '../../../assets/brands/' + ({ codex: 'codex.png', dsh: 'deepseek.svg', claude: 'claude.svg', kimi: 'kimi.svg', grok: 'grok.svg', antigravity: 'antigravity.svg' }[engine] || 'codex.png');
  mark.append(image); return mark;
}
function identityButton(memberId, name, engine, roster = false) {
  const control = node('button', 'member-identity'); control.type = 'button'; control.dataset.memberId = memberId;
  control.title = t('Edit identity prompt'); control.setAttribute('aria-label', t('Edit identity prompt') + ': ' + name);
  control.append(avatar(engine, roster ? '' : 'turn-avatar'), node(roster ? 'strong' : 'span', 'identity-name', name));
  control.onclick = () => openIdentity(memberId);
  return control;
}
function openIdentity(memberId) {
  const member = group?.participants.find(p => p.id === memberId); if (!member) return;
  identityTarget = { groupId: group.id, memberId }; identityReturnFocus = root.activeElement;
  $('identityMember').replaceChildren(avatar(member.engine), node('strong', '', member.name));
  $('identityPrompt').value = member.identityPrompt || ''; $('identityError').textContent = '';
  updateIdentityState(); $('identityDialog').showModal(); $('identityPrompt').focus();
}
function updateIdentityState() {
  if (!identityTarget) return;
  if (identityTarget.groupId !== group?.id) { $('identityDialog').close(); return; }
  const member = group.participants.find(p => p.id === identityTarget.memberId);
  const busy = group.verifying || verifyingMembers.has(member?.id)
    || group.deliveries.some(d => d.participantId === member?.id && openStatuses.has(d.status));
  const notice = !member || member.removed || member.removalPending ? 'This member has been removed.'
    : member.recoveryRequired ? 'Recovery needs verification'
      : busy ? 'Wait for this member to finish replying or stop it before editing its identity.' : '';
  $('identityBusy').textContent = t(notice); $('identityBusy').hidden = !notice;
  $('saveIdentity').disabled = identitySaving || Boolean(notice);
  $('identityPrompt').readOnly = identitySaving || !member || member.removed || member.removalPending;
  $('identityDialog').querySelector('[data-close]').disabled = identitySaving;
}
function markdown(text) {
  const fragment = window.CamelliaMarkdown.render(document, text, { allowImages: true,
    copyLabel: t('Copy code'), copiedLabel: t('Copied'), failedLabel: t('Copy failed'), wrapLabel: t('Word wrap') });
  fragment.querySelectorAll('code').forEach(code => { if (!code.closest('pre')) code.classList.add('md-inline'); });
  for (const [selector, className] of [['table', 'md-table'], ['ul, ol', 'md-list'], ['blockquote', 'md-quote'], ['hr', 'md-rule'], ['.md-code-header .actions', 'md-code-actions']]) {
    fragment.querySelectorAll(selector).forEach(element => element.classList.add(className));
  }
  return fragment;
}
function markdownHtml(text) {
  return window.CamelliaMarkdown.renderHtml(document, text, { allowImages: true,
    copyLabel: t('Copy code'), copiedLabel: t('Copied'), failedLabel: t('Copy failed'), wrapLabel: t('Word wrap') });
}
function reconcileChildren(container, desired) {
  let current = container.firstChild;
  for (const next of desired) {
    if (current === next) current = current.nextSibling;
    else container.insertBefore(next, current);
  }
  while (current) { const old = current; current = current.nextSibling; old.remove(); }
}
function copyAction(text, assistant) {
  const actions = node('div', 'message-actions' + (assistant ? ' turn-actions' : ''));
  const copy = button('', async () => { await navigator.clipboard.writeText(text); copy.title = t('Message copied'); copy.setAttribute('aria-label', t('Message copied')); }, 'message-copy');
  copy.title = t('Copy message'); copy.setAttribute('aria-label', t('Copy message'));
  copy.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="3"/><path d="M15 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/></svg>';
  actions.append(copy); return actions;
}
function resizeComposer() {
  const input = $('message'); input.style.height = 'auto';
  input.style.height = Math.min(Math.max(input.scrollHeight, 52), 180) + 'px';
  $('send').disabled = isSending() || rich.uploading || (!input.value.trim() && !attachments.length);
}
function cancelLatestScroll() {
  if (latestScrollFrame !== null) cancelAnimationFrame(latestScrollFrame);
  latestScrollFrame = null;
}
function scrollToLatest() {
  cancelLatestScroll();
  if (!group || !isVisible()) return;
  followingOutput = true;
  const id = group.id, ticket = loading, scroll = $('chatScroll');
  scroll.scrollTop = scroll.scrollHeight;
  // The composer or embedded surface may finish layout after history renders.
  latestScrollFrame = requestAnimationFrame(() => {
    latestScrollFrame = null;
    if (followingOutput && isVisible() && group?.id === id && ticket === loading) scroll.scrollTop = scroll.scrollHeight;
  });
}
for (const event of ['wheel', 'touchstart', 'pointerdown']) $('chatScroll').addEventListener(event, cancelLatestScroll, { passive: true });
function readHistory() { followingOutput = false; scrollIntentUntil = 0; cancelLatestScroll(); }
$('chatScroll').addEventListener('camellia:process-reading', readHistory);
$('chatScroll').addEventListener('wheel', event => { scrollIntentUntil = performance.now() + 250; if (event.deltaY < 0) followingOutput = false; }, { passive: true });
for (const event of ['pointerdown', 'touchstart']) $('chatScroll').addEventListener(event, () => { scrollInteracting = true; }, { passive: true });
for (const event of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) window.addEventListener(event, () => {
  if (scrollInteracting) { scrollInteracting = false; scrollIntentUntil = performance.now() + 250; }
}, { passive: true });
$('chatScroll').addEventListener('scroll', () => {
  const scroll = $('chatScroll');
  if (scrollInteracting || performance.now() < scrollIntentUntil) {
    if (scroll.scrollTop < lastScrollTop) followingOutput = false;
    else if (scroll.scrollTop > lastScrollTop && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 2) followingOutput = true;
  }
  lastScrollTop = scroll.scrollTop;
});
$('chatScroll').addEventListener('keydown', event => {
  if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) cancelLatestScroll();
  if (event.target.closest('input, textarea, select, button') || event.target.isContentEditable) return;
  scrollIntentUntil = performance.now() + 250;
  if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || event.key === ' ' && event.shiftKey) followingOutput = false;
});
async function call(action, payload) {
  const result = await desktop.discussion(action, payload);
  if (!result?.ok) {
    // Older main processes only return this string. A renderer reload cannot
    // load their updated discussion handlers; the app itself must restart.
    const unsupported = result?.code === 'DISCUSSION_ACTION_UNSUPPORTED' || result?.error === 'Unknown discussion action';
    throw Object.assign(new Error(unsupported ? 'This feature is not loaded. Restart Camellia, then try again.'
      : result?.error || 'Discussion request failed.'), { action, code: unsupported ? 'DISCUSSION_ACTION_UNSUPPORTED' : result?.code });
  }
  return result;
}
function storeDraft(id, draft) {
  drafts.set(id, draft);
  try { localStorage.setItem(draftPrefix + id, JSON.stringify(draft)); return true; }
  catch {
    const failure = new Error('Could not save the draft on this computer. Keep this page open until you copy or send it.');
    sendErrors.set(id, failure); if (group?.id === id) error(failure); return false;
  }
}
function rememberDraft(immediate = false) {
  if (!group) return true;
  clearTimeout(draftTimer);
  const id = group.id, draft = { text: $('message').value, selected: [...selected], mode: $('replyMode').value, attachments: [...attachments] };
  const save = () => {
    const identity = id + JSON.stringify(draft.attachments.map(file => [file.id, file.path]));
    if (identity !== cleanupReferenceIdentity) {
      cleanupReferenceIdentity = identity;
      void desktop.storageReferencesChanged?.();
    }
    return storeDraft(id, draft);
  };
  if (immediate) return save();
  draftTimer = setTimeout(save, 250);
  return true;
}
function readDraft(id) {
  if (drafts.has(id)) return drafts.get(id);
  try {
    const draft = JSON.parse(localStorage.getItem(draftPrefix + id));
    if (draft) return { text: typeof draft.text === 'string' ? draft.text : '',
      selected: Array.isArray(draft.selected) ? draft.selected.filter(value => typeof value === 'string') : [],
      mode: ['serial', 'debate'].includes(draft.mode) ? draft.mode : 'parallel', attachments: Array.isArray(draft.attachments) ? draft.attachments : [] };
  } catch { /* A damaged optional draft must not hide persisted discussion history. */ }
  return null;
}
function renderReplyTarget() {
  const bar = $('replyTarget');
  bar.hidden = !replyTarget;
  if (!replyTarget) { $('message').placeholder = t('Share a question or paste material…'); return; }
  const member = group?.participants.find(p => p.id === replyTarget.speakerId);
  $('replyTargetText').textContent = t('Continuing from {0}').replace('{0}', member?.name || replyTarget.speakerName || '');
}
function upsertGroup(summary) {
  if (!summary) return;
  const index = groups.findIndex(row => row.id === summary.id);
  if (index < 0) groups.push(summary);
  else groups[index] = { ...groups[index], ...summary };
  groups.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastMessageAt - a.lastMessageAt || a.id.localeCompare(b.id));
}
function renderGroups() {
  if (renamingId) return;
  $('groupList').replaceChildren(...groups.map(row => navigation.discussionRow(row, { open: id => load(id).catch(error), actions: openGroupMenu, activeId: group?.id })));
  if (!groups.length) $('groupList').append(node('div', 'ws-empty', t('No discussions. Click + to start.')));
}
function confirmDeleteGroup(row) {
  if (row.active) { error(new Error('Stop all replies before deleting this discussion.')); return; }
  deleteTarget = row.id; $('deleteTitle').textContent = row.title; $('deleteError').textContent = '';
  $('deleteConfirm').disabled = false; $('deleteDialog').showModal(); $('deleteCancel').focus();
}
function closeGroupMenu(restore = false) {
  if (!groupMenu) return;
  const { element, id } = groupMenu; element.remove(); groupMenu = null;
  if (restore) $('groupList').querySelector('[data-group-id="' + id + '"] .session-more')?.focus();
}
function openGroupMenu(anchor, row, position) {
  closeGroupMenu(); row = groups.find(value => value.id === row.id) || row;
  const menu = node('div', 'dsh-pop action-menu'); menu.setAttribute('role', 'menu');
  const actions = [
    { label: 'Rename', action: 'rename', run: () => renameGroup(row) },
    { label: row.pinned ? 'Unpin' : 'Pin discussion', action: 'pin', run: async () => {
      const result = await call('pin', { id: row.id, pinned: !row.pinned });
      groups = result.groups; if (group?.id === row.id && result.group.revision >= group.revision) group = result.group; render();
    } },
    { label: 'Delete discussion', action: 'delete', disabled: row.active, run: () => confirmDeleteGroup(row) },
  ];
  for (const action of actions) {
    const item = button('', async () => { closeGroupMenu(); await action.run(); }, 'pop-row' + (action.action === 'delete' ? ' danger' : ''));
    item.append(node('span', '', t(action.label))); item.dataset.action = action.action; item.setAttribute('role', 'menuitem');
    item.disabled = Boolean(action.disabled); item.title = t(action.disabled ? 'Stop all replies before deleting this discussion.' : action.label); menu.append(item);
  }
  menu.onkeydown = event => {
    const items = [...menu.querySelectorAll('button:not(:disabled)')];
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); const index = items.indexOf(root.activeElement);
      items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeGroupMenu(true); }
    if (event.key === 'Tab') closeGroupMenu(true);
  };
  body.append(menu); const rect = anchor.getBoundingClientRect();
  const width = menu.offsetWidth, height = menu.offsetHeight;
  let left = position?.x ?? rect.left;
  let top = position?.y ?? rect.bottom + 4;
  if (left + width > innerWidth - 8) left -= width;
  if (top + height > innerHeight - 8) top -= height;
  menu.style.left = Math.max(8, Math.min(innerWidth - width - 8, left)) + 'px';
  menu.style.top = Math.max(8, Math.min(innerHeight - height - 8, top)) + 'px';
  groupMenu = { element: menu, id: row.id }; menu.querySelector('button')?.focus();
}
function renameGroup(row) {
  if (onRename) { onRename(row); return; }
  const item = $('groupList').querySelector('[data-group-id="' + row.id + '"]'); if (!item) return;
  renamingId = row.id;
  const input = node('input', 'session-rename-input'); input.value = row.title; input.maxLength = 120; input.setAttribute('aria-label', t('Discussion topic'));
  item.querySelector('.session-item-text').replaceChildren(input); input.focus(); input.select();
  let done = false;
  const finish = async save => {
    if (done) return; done = true;
    try {
      if (save && input.value.trim() !== row.title) {
        const result = await call('rename', { id: row.id, title: input.value }); groups = result.groups;
        if (group?.id === row.id && result.group.revision >= group.revision) group = result.group;
      }
    } catch (err) { error(err); }
    finally { renamingId = null; render(); }
  };
  input.onclick = event => event.stopPropagation();
  input.onkeydown = event => { event.stopPropagation(); if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); void finish(event.key === 'Enter'); } };
  input.onblur = () => void finish(true);
}
async function discardGroup(id, nextGroups) {
  const index = groups.findIndex(row => row.id === id); groups = nextGroups;
  drafts.delete(id); sendErrors.delete(id); try { localStorage.removeItem(draftPrefix + id); } catch { /* optional draft */ }
  if (group?.id === id) {
    ++loading; group = null; selected.clear(); attachments = [];
    for (const state of partialStreams.values()) state.stream.dispose();
    partialStreams.clear(); messageNodes.clear(); $('messages').replaceChildren(); $('message').value = '';
    try { localStorage.removeItem(selectedGroupKey); } catch { /* optional selection */ }
    const next = groups[Math.max(0, Math.min(index, groups.length - 1))];
    if (next) await load(next.id);
  }
  render();
}
root.addEventListener('click', event => { if (groupMenu && !groupMenu.element.contains(event.target) && !event.target.closest('.session-more')) closeGroupMenu(); });
$('groupList').addEventListener('scroll', () => closeGroupMenu());
function reason(value) {
  if (['unknown-runtime-policy', 'unverified-connection', 'incomplete-enforcement', 'evidence-mismatch'].includes(value)) return t('This connection is not verified for discussions yet.');
  return t(value || 'The response did not finish. You can retry it explicitly.');
}
function renderMembers() {
  const members = group.participants.filter(p => !p.removed);
  selected = new Set([...selected].filter(id => members.some(p => p.id === id)));
  $('memberCount').textContent = `${members.length} / 4`;
  $('noMembers').hidden = members.length > 0;
  $('recipientRow').hidden = !members.length;
  $('addMember').disabled = members.length >= 4;
  $('connectionNotice').hidden = !members.some(p => !p.capability.available);
  $('connectionNotice').textContent = t(members.some(p => p.verifying || verifyingMembers.has(p.id))
    ? 'Verifying member connections… You can keep writing.' : 'Some members are unavailable. Open Members for details.');
  $('roster').replaceChildren(...members.map(p => {
    const card = node('div', 'member-card'); card.dataset.memberId = p.id;
    const head = node('div', 'member-head'); head.append(identityButton(p.id, p.name, p.engine, true));
    const badges = node('div', 'member-badges');
    if (group.leadParticipantId === p.id) {
      const lead = node('span', 'member-lead');
      lead.append(icon('M3.5 19h17M4 8l4.5 4L12 6l3.5 6L20 8l-1.5 8h-13L4 8z', 'member-lead-icon'), node('span', '', t('Group lead')));
      badges.append(lead);
    }
    const engineName = { claude: 'Claude Code', codex: 'Codex CLI', dsh: 'DeepSeek Harness', kimi: 'Kimi Code', antigravity: 'Antigravity', grok: 'Grok Build' }[p.engine] || p.engine;
    const model = node('span', 'member-model', `${engineName} · ${p.connection === 'api' ? 'API' : t('Subscription')} · ${p.model}`); model.title = model.textContent;
    const active = group.deliveries.find(d => d.participantId === p.id && openStatuses.has(d.status));
    const verifying = p.verifying || verifyingMembers.has(p.id);
    const verificationError = verificationErrors.get(p.id) || p.verificationError;
    const label = p.recoveryRequired ? 'Recovery needs verification' : verifying ? 'Verifying connection…' : active ? stateLabels[active.phase || active.status] : p.capability.available ? 'Ready' : p.capability.supported === false ? 'Not supported yet' : verificationError && verificationError !== 'Discussion cancelled' ? 'Connection verification failed' : 'Connection not verified';
    const state = p.recoveryRequired ? 'error' : verifying ? 'verifying' : active ? 'busy'
      : p.capability.available ? 'ready' : verificationError && verificationError !== 'Discussion cancelled' ? 'error' : 'idle';
    const status = node('span', 'member-state', t(label)); status.dataset.state = state;
    badges.append(status); head.append(badges);

    const info = node('div', 'member-info');
    info.append(model);
    const meta = node('div', 'member-meta');
    if (p.accountLabel) { const account = node('span', 'member-account', p.accountLabel); account.title = p.accountLabel; meta.append(account); }
    if (p.usage?.total > 0) {
      const usage = p.usage;
      meta.append(node('span', 'member-usage',
        t('{0} tok').replace('{0}', compactTokens(usage.total))
        + (usage.contextWindow > 0 ? ' · ' + Math.min(100, Math.round(usage.contextUsed / usage.contextWindow * 100)) + '% ctx' : '')
        + (usage.speed > 0 && active && openStatuses.has(active.status) ? ' · ' + (usage.speed >= 100 ? usage.speed.toFixed(0) : usage.speed.toFixed(1)) + ' tok/s' : '')));
    }
    if (meta.childElementCount) info.append(meta);
    if (!p.capability.available && (verificationError || p.capability.detail)) info.append(node('p', 'member-detail', t(verifying ? p.capability.detail || 'Verifying connection…' : verificationError || p.capability.detail)));

    const actions = node('div', 'member-actions');
    if (verifying || !p.capability.available && p.capability.canVerify) {
      const verify = button(t(verifying ? 'Cancel verification' : 'Verify connection'), async () => {
        if (verifying) { await call('cancel-member-verification', { id: group.id, participantId: p.id }); return; }
        const id = group.id;
        verifyingMembers.add(p.id); verificationErrors.delete(p.id); renderMembers();
        try {
          const result = await call('verify-member', { id, participantId: p.id });
          if (group?.id === id && result.group.revision >= group.revision) group = result.group; if (result.groups) groups = result.groups; render();
        } catch (err) { verificationErrors.set(p.id, err.message); }
        finally { verifyingMembers.delete(p.id); if (group) renderMembers(); }
      }, 'btn-secondary');
      if (!verifying) verify.classList.add('member-action-accent');
      actions.append(verify);
    }
    if (active) actions.append(button(t('Stop'), () => mutate('stop', { participantId: p.id }), 'btn-secondary danger member-action-stop'));
    const delegate = button(t(p.canDelegate ? 'Disallow task delegation' : 'Allow task delegation'),
      () => mutate('set-delegation', { participantId: p.id, canDelegate: !p.canDelegate }), 'btn-secondary');
    delegate.classList.add('member-action-toggle'); delegate.dataset.on = String(Boolean(p.canDelegate));
    actions.append(delegate);
    if (p.canDelegate && group.leadParticipantId !== p.id) actions.append(button(t('Make group lead'),
      () => mutate('set-lead', { participantId: p.id }), 'btn-secondary member-action-lead'));
    const remove = button(t('Remove'), () => mutate('remove-member', { participantId: p.id }));
    remove.classList.add('member-remove');
    actions.append(remove);

    card.append(head, info, actions);
    return card;
  }));
  $('mentions').replaceChildren(...members.map(p => {
    const order = $('replyMode').value === 'serial' && selected.has(p.id) ? String([...selected].indexOf(p.id) + 1) : '';
    const chip = button('', () => {
      if (!selected.has(p.id) && p.capability.supported === false) { $('membersPanel').showModal(); return; }
      selected.has(p.id) ? selected.delete(p.id) : selected.add(p.id); renderMembers(); rememberDraft();
      $('mentions').querySelector('[data-mention-id="' + p.id + '"]')?.focus({ preventScroll: true }); }, 'goal-chip mention');
    chip.append(avatar(p.engine), node('span', 'mention-name', '@' + p.name));
    if (order) chip.append(node('span', 'mention-order', order));
    chip.title = p.name + ' · ' + p.model + (p.verifying ? ' · ' + t('Verifying connection…') : p.capability.available ? '' : ' · ' + t(p.verificationError || p.capability.detail || 'Connection not verified'));
    chip.dataset.mentionId = p.id; chip.setAttribute('aria-pressed', String(selected.has(p.id)));
    chip.disabled = p.removalPending || p.recoveryRequired; return chip;
  }));
  $('sendHint').textContent = selected.size ? t($('replyMode').value === 'serial' ? 'Each member sees the previous reply.'
    : $('replyMode').value === 'debate' ? 'Members answer independently, then cross-examine disagreements.'
    : 'Selected members reply independently.') : t('No mentions: save a note without calling a model.');
  const unchecked = [...selected].map(id => members.find(p => p.id === id)).filter(p => p && !p.capability.available && p.capability.canVerify);
  if (group.verifying) $('sendHint').textContent = t('Verifying selected connections in the background. Ready members reply now.');
  else if (unchecked.length) $('sendHint').textContent = t('Unverified members are checked after sending; their replies start automatically.');
  else if (isSending()) $('sendHint').textContent = t('Preparing to send…');
  else if (selected.size && group.participants.some(p => selected.has(p.id) && p.capability.mode === 'native-tools')) $('sendHint').textContent = t('Tool tasks share this group folder and run one at a time.');
  // A send can be waiting on catalog/member resolution before a delivery
  // exists. `preparing` reports that host-side operation so Stop remains
  // usable during the entire admission phase.
  $('stopAll').disabled = !group.preparing && !group.verifying && !group.stopping && !isSending()
    && !group.deliveries.some(d => openStatuses.has(d.status));
}
function partialBody(delivery) {
  let state = partialStreams.get(delivery.id);
  if (!state) {
    const body = node('div', 'message-body md');
    const stream = window.CamelliaStreamingMarkdown.create(body, {
      render: markdownHtml,
      codeBlock: (language, code) => markdownHtml('```' + language + '\n' + (code || '') + '\n```'),
    });
    state = { body, stream, text: '' };
    partialStreams.set(delivery.id, state);
  }
  if (state.text !== delivery.partialText) {
    state.text = delivery.partialText || '';
    state.stream.append(state.text, state.text);
    state.stream.flush();
  }
  return state.body;
}
function renderMessages() {
  const container = $('messages'), scroll = $('chatScroll'), position = scroll.scrollTop;
  const desired = [], activeDeliveries = new Set();
  const lastByRequest = new Map(group.messages.map(m => [m.requestId, m.id]));
  const anchors = new Map();
  for (const m of group.messages) {
    let item = messageNodes.get(m.id);
    if (!item) {
    const assistant = m.role !== 'user';
    item = node('article', 'message ' + m.role + (assistant ? ' turn' : ' msg-user'));
    const header = node('div', 'message-header turn-meta');
    item.dataset.messageId = m.id;
    if (assistant) header.append(identityButton(m.speakerId, m.speakerName, group.participants.find(p => p.id === m.speakerId)?.engine));
    if (m.role === 'user' && m.delegation) {
      const source = group.participants.find(p => p.id === m.delegation.participantId);
      const target = group.participants.find(p => p.id === m.delegation.targetParticipantId);
      if (source) header.append(identityButton(source.id, source.name, source.engine));
      header.append(node('span', 'delegation-target', '→ @' + (target?.name || m.delegation.targetParticipantId)));
    } else if (m.role === 'user') {
      const request = group.requests.find(r => r.id === m.requestId);
      const names = [...new Set((request?.deliveryIds || []).map(id => group.deliveries.find(d => d.id === id)?.participantId))]
        .map(id => group.participants.find(p => p.id === id)?.name).filter(Boolean);
      if (names.length) header.append(node('span', '', names.map(name => '@' + name).join(' ')));
    }
    const body = node('div', 'message-body md' + (assistant ? '' : ' bubble'));
    body.append(markdown(m.text));
    if (header.childNodes.length) item.append(header);
    const actions = copyAction(m.text, assistant);
    if (assistant) {
      const continueAction = button(t('Continue from this reply'), () => {
        replyTarget = m;
        selected = new Set([m.speakerId]);
        renderMembers();
        $('message').value = '';
        $('message').placeholder = t('Continue the discussion from this reply…');
        $('message').focus();
        renderReplyTarget();
      }, 'message-copy');
      continueAction.title = t('Continue from this reply');
      continueAction.setAttribute('aria-label', t('Continue from this reply'));
      continueAction.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 12a8 8 0 0 1 8-8h5"/><path d="m14 1 3 3-3 3"/><path d="M20 12a8 8 0 0 1-8 8H7"/><path d="m10 23-3-3 3-3"/></svg>';
      actions.append(continueAction);
    }
    item.append(body, actions); messageNodes.set(m.id, item);
    if (m.attachments?.length) { const row = node('div', 'attach-row discussion-message-attachments'); rich.attachments(row, m.attachments); item.append(row); }
    }
    if (m.role === 'assistant') rich.renderTools(item, group.deliveries.find(d => d.id === m.deliveryId));
    desired.push(item);
    if (lastByRequest.get(m.requestId) === m.id) { const anchor = document.createComment('response'); desired.push(anchor); anchors.set(m.requestId, anchor); }
  }
  for (const d of group.deliveries.filter(d => d.status !== 'completed' && !d.serialResolution)) {
    activeDeliveries.add(d.id);
    const member = group.participants.find(p => p.id === d.participantId), item = node('article', 'message pending turn'); item.dataset.deliveryId = d.id;
    const phase = d.blockedReason === 'verifying' ? 'verifying' : d.phase || d.status;
    const blocked = d.blockedReason && d.blockedReason !== 'queued' ? t(blockedLabels[d.blockedReason] || d.blockedReason) : null;
    const header = node('div', 'message-header turn-meta');
    header.append(identityButton(d.participantId, member?.name || '', member?.engine),
      node('span', 'response-status', '· ' + (blocked || t(stateLabels[phase] || d.status))));
    item.append(header);
    rich.renderTools(item, d);
    if (d.partialText) item.append(partialBody(d));
    if (openStatuses.has(d.status)) {
      const actions = node('div', 'response-actions'); actions.append(button(t('Stop'), () => mutate('stop', { deliveryId: d.id }))); item.append(actions);
    }
    if (['failed', 'cancelled', 'interrupted'].includes(d.status)) {
      const unavailable = ['unknown-runtime-policy', 'unverified-connection', 'incomplete-enforcement', 'evidence-mismatch'].includes(d.reason);
      const detail = verificationErrors.get(member?.id) || member?.verificationError || failures.get(d.id);
      item.append(node('p', 'pending-state', d.status === 'failed'
        ? reason(detail || unavailable && member?.capability.detail || d.reason) : t(stateLabels[d.status])));
      const actions = node('div', 'response-actions');
      if (!member?.removed) {
        if (member?.capability.supported === false) actions.append(button(t('View members'), () => $('membersPanel').showModal()));
        else if (d.recovery === 'prelaunch') actions.append(button(t('Retry'), () => {
          const sourceGroup = group.id;
          const actionId = crypto.randomUUID();
          saveIntent(sourceGroup, { action: 'retry', deliveryId: d.id, actionId });
          return mutate('retry', { deliveryId: d.id, actionId }, true).then(() => clearIntent(sourceGroup), () => {});
        }));
        else if (d.allowedActions?.includes('recover'))
          actions.append(button(t('Check activity'), () => mutate('recover-activity', { participantId: d.participantId })));
        else if (d.allowedActions?.includes('retry') || !d.allowedActions)
          actions.append(button(t('Retry'), () => {
            const sourceGroup = group.id;
            const prior = readIntent(sourceGroup);
            const actionId = prior?.action === 'retry' && prior.deliveryId === d.id ? prior.actionId : crypto.randomUUID();
            saveIntent(sourceGroup, { action: 'retry', deliveryId: d.id, actionId });
            return mutate('retry', { deliveryId: d.id, actionId }, true).then(() => clearIntent(sourceGroup), () => {});
          }));
      }
        if (d.allowedActions?.includes('skip') || !d.allowedActions && group.requests.find(r => r.id === d.requestId)?.mode === 'serial')
        actions.append(button(t('Skip'), () => {
          const sourceGroup = group.id;
          const prior = readIntent(sourceGroup);
          const actionId = prior?.action === 'skip' && prior.deliveryId === d.id ? prior.actionId : crypto.randomUUID();
          saveIntent(sourceGroup, { action: 'skip', deliveryId: d.id, actionId });
          return mutate('resolve-serial', { deliveryId: d.id, resolution: 'skip', actionId }, true).then(() => clearIntent(sourceGroup), () => {});
        }));
      item.append(actions);
    }
    const anchor = anchors.get(d.requestId);
    if (anchor) desired.splice(desired.indexOf(anchor), 0, item); else desired.push(item);
  }
  for (const [id, state] of partialStreams) if (!activeDeliveries.has(id)) { state.stream.dispose(); partialStreams.delete(id); }
  reconcileChildren(container, desired);
  if (followingOutput) scrollToLatest();
  else scroll.scrollTo({ top: position, behavior: 'instant' });
}
function render() {
  onChange(group?.id || null);
  const empty = !group?.messages.length;
  $('welcome').hidden = !empty; $('welcome').classList.toggle('empty-state', empty);
  $('firstGroup').hidden = Boolean(group); $('groupView').hidden = !group; $('groupActions').hidden = !group;
  $('groupTitle').textContent = group?.title || t('New discussion');
  $('welcomeHint').textContent = t(group ? 'Choose who should reply, then share your first question.' : 'Create a group, add models, and choose who replies to each message.');
  renderGroups();
  updateIdentityState();
  rich.render();
  if (!group) return;
  renderMembers(); renderMessages(); renderDiscussionMetrics(); resizeComposer();
  renderReplyTarget();
}
async function load(id, refresh = false) {
  const ticket = ++loading;
  if (!refresh) rememberDraft(true);
  const result = await call('load', { id, refresh });
  if (ticket !== loading) return;
  if (result.group?.id !== id) return;
  const intent = readIntent(id);
  if (intent?.action === 'send' && requestKey(result.group, intent.requestId)) {
    clearIntent(id);
    // The host committed this exact request, but its acknowledgement was lost.
    // Settle the matching draft now; the source text and attachments have
    // already become a public message.
    const draft = readDraft(id);
    if (draft && draft.text === intent.text) {
      const next = { ...draft, text: '',
        attachments: draft.attachments.filter(file => !(intent.attachments || []).some(id => id === file.id)) };
      storeDraft(id, next);
      if (group?.id === id) { $('message').value = next.text; attachments = normalizeAttachments(next.attachments); }
    }
  }
  if (!refresh) { closeGroupMenu(); setSidebarOpen(false); }
  const changed = group?.id !== id;
  if (!changed && snapshotIsStale(group, result.group)) return;
  upsertGroup(result.summary);
  group = result.group;
  if (!refresh || changed) followingOutput = true;
  try { localStorage.setItem(selectedGroupKey, id); } catch { /* Selection is optional; discussion data is saved by the service. */ }
  if (changed) {
    composerEditor.reset();
    for (const state of partialStreams.values()) state.stream.dispose();
    partialStreams.clear(); messageNodes.clear();
    const draft = readDraft(id); $('message').value = draft?.text || ''; selected = new Set(draft?.selected || []);
    $('replyMode').value = ['serial', 'debate'].includes(draft?.mode) ? draft.mode : 'parallel';
    attachments = normalizeAttachments(draft?.attachments || []);
    replyTarget = null;
    clearNotice();
  }
  if (sendErrors.has(id)) error(sendErrors.get(id));
  render(); renderReplyTarget();
  if (!refresh) scrollToLatest();
}
async function mutate(action, payload, throwError = false) {
  if (!group) return;
  const id = group.id;
  try {
    clearNotice(); const result = await call(action, { id, ...payload });
    if (group?.id === id && result.group.revision >= group.revision) group = result.group;
    if (result.groups) groups = result.groups; render();
    return result;
  } catch (err) { error(err); if (throwError) throw err; }
}
async function catalog({ preserveDraft = true, requireBinding } = {}) {
  const result = await call('catalog');
  const previous = $('binding').value, name = $('memberName').value;
  bindings = result.bindings;
  runtimeOptions = result.runtimes || [];
  renderProviders();
  if (requireBinding && !bindings.some(row => row.id === requireBinding)) {
    $('binding').value = ''; bindingChanged();
    $('bindingStatus').textContent = t('This model or account changed. Refresh models and add the member again.');
  }
  if (preserveDraft && (previous === $('binding').value || requireBinding)) $('memberName').value = name;
}
function matchingBindings() { return bindings.filter(row => row.binding.engine === $('engine').value && row.binding.connection === $('connection').value); }
function canInstallRuntime(engine = $('engine').value, connection = $('connection').value) {
  return runtimeOptions.find(row => row.engine === engine && row.connection === connection)?.canInstall
    ?? bindings.some(row => row.binding.engine === engine && row.binding.connection === connection && row.capability.canInstall);
}
function renderProviders() {
  const subscription = $('connection').querySelector('option[value="subscription"]');
  subscription.hidden = subscription.disabled = !['codex', 'kimi', 'antigravity'].includes($('engine').value);
  if (subscription.disabled && $('connection').value === 'subscription') $('connection').value = 'api';
  for (const option of $('engine').options) {
    const connection = ['codex', 'kimi', 'antigravity'].includes(option.value) ? $('connection').value : 'api';
    const missing = canInstallRuntime(option.value, connection);
    option.textContent = harnessLabels.get(option.value) + (missing ? ' · ' + t('Not installed') : '');
  }
  const api = $('connection').value === 'api', previous = $('provider').value || selectedProvider;
  $('bindingLabel').textContent = t(api ? 'Model and provider' : 'Model and account');
  $('providerField').hidden = !api; $('providerHint').hidden = !api;
  const providers = new Map(matchingBindings().filter(row => row.providerId).map(row => [row.providerId, row.providerLabel]));
  const all = node('option', '', t('All enabled providers')); all.value = '';
  $('provider').replaceChildren(all, ...[...providers].map(([id, label]) => { const option = node('option', '', label); option.value = id; return option; }));
  if (providers.has(previous)) $('provider').value = previous;
  renderBindings();
}
function renderBindings() {
  const filtered = matchingBindings().filter(row => $('connection').value !== 'api' || !$('provider').value || row.providerId === $('provider').value);
  const previous = $('binding').value;
  $('binding').replaceChildren(...filtered.map(row => {
    const detail = row.binding.connection === 'api' ? row.providerLabel : row.accountLabel;
    const option = node('option', '', row.label + (detail ? ' · ' + detail : '')); option.value = row.id; return option;
  }));
  if (filtered.some(row => row.id === previous)) $('binding').value = previous;
  if (!filtered.length) { const option = node('option', '', t('No configured models')); option.value = ''; $('binding').append(option); }
  bindingChanged();
}
function bindingChanged() {
  const row = bindings.find(row => row.id === $('binding').value);
  $('memberName').value = row?.label || '';
  updateBindingStatus();
}
function updateMemberControls() {
  const row = bindings.find(row => row.id === $('binding').value), busy = Boolean(installingRuntime || verifyingBinding);
  for (const id of ['engine', 'connection', 'provider', 'binding', 'refreshModels']) $(id).disabled = busy;
  $('saveMember').disabled = busy || !row || row.capability.supported === false;
  $('installRuntime').disabled = busy;
  $('installRuntime').setAttribute('aria-busy', String(Boolean(installingRuntime)));
  $('verifyBinding').disabled = Boolean(installingRuntime);
  $('memberDialog').querySelector('[data-close]').textContent = t(installingRuntime ? 'Close' : 'Cancel');
}
function updateBindingStatus() {
  const row = bindings.find(row => row.id === $('binding').value);
  const missingRuntime = canInstallRuntime();
  $('bindingStatus').textContent = installingRuntime ? t('Installing Harness…') : missingRuntime ? t('This harness is not installed. Install it here to continue.')
    : !row ? t('Add an API route or sign in to a subscription in Settings, then refresh models.') : row.capability.available ? t('Ready for discussions.') : t(row.capability.canVerify
    ? 'Add this member now. Its connection is verified automatically in the background.'
    : row.capability.detail || 'This connection is not verified for discussions yet.');
  $('installRuntime').hidden = !desktop.runtimeEnsure || !missingRuntime && !installingRuntime;
  $('saveMember').hidden = !$('installRuntime').hidden;
  $('installRuntime').textContent = t(installingRuntime ? 'Installing Harness…' : 'Install Harness');
  $('verifyBinding').hidden = Boolean(installingRuntime) || !row?.capability.canVerify;
  updateMemberControls();
}
async function newGroup() {
  $('title').value = ''; $('createError').textContent = '';
  try {
    const { templates } = await call('templates');
    $('templateSelect').replaceChildren(node('option', '', t('No template')), ...templates.map(template => {
      const option = node('option', '', template.title); option.value = template.title; return option;
    }));
  } catch { $('templateSelect').replaceChildren(node('option', '', t('No template'))); }
  $('templateSelect').value = '';
  $('groupDialog').showModal(); $('title').focus();
}
$('home').onclick = () => desktop.switchMode('home'); $('settings').onclick = () => desktop.openSettingsWindow();
$('newGroup').onclick = newGroup; $('firstGroup').onclick = newGroup;
$('saveTemplate').onclick = async () => {
  if (!group) return;
  $('templateName').value = group.title; $('templateError').textContent = '';
  $('templateDialog').showModal(); $('templateName').focus(); $('templateName').select();
};
$('templateForm').onsubmit = async event => {
  event.preventDefault();
  if (!group) return;
  const submit = event.currentTarget.querySelector('[type=submit]'); if (submit.disabled) return; submit.disabled = true;
  try {
    await call('save-template', { id: group.id, title: $('templateName').value, mode: $('replyMode').value });
    $('templateDialog').close();
  } catch (err) { $('templateError').textContent = t(err.message); }
  finally { submit.disabled = false; }
};
$('deleteConfirm').onclick = async () => {
  const id = deleteTarget; if (!id || $('deleteConfirm').disabled) return;
  $('deleteConfirm').disabled = true; $('deleteError').textContent = '';
  try { const result = await call('delete', { id }); $('deleteDialog').close(); await discardGroup(id, result.groups); }
  catch (err) { $('deleteError').textContent = t(err.message); }
  finally { $('deleteConfirm').disabled = false; }
};
$('deleteDialog').addEventListener('close', () => { const id = deleteTarget; deleteTarget = null; $('groupList').querySelector('[data-group-id="' + id + '"]')?.focus(); });
$('membersToggle').onclick = () => $('membersPanel').showModal();
for (const el of root.querySelectorAll('[data-close]')) el.onclick = () => $(el.dataset.close).close();
$('createForm').onsubmit = async event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('[type=submit]'); if (submit.disabled) return; submit.disabled = true;
  try {
    const template = $('templateSelect').value;
    const result = template
      ? await call('apply-template', { title: $('title').value, template })
      : await call('create', { title: $('title').value });
    $('groupDialog').close(); groups = (await call('list')).groups;
    await load(result.group.id);
    if (template && result.mode) { $('replyMode').value = result.mode; rememberDraft(); }
  }
  catch (err) { if ($('groupDialog').open) $('createError').textContent = t(err.message); else error(err); }
  finally { submit.disabled = false; }
};
$('addMember').onclick = async () => { try { await catalog({ preserveDraft: false }); $('memberIdentityPrompt').value = ''; $('memberCanDelegate').checked = false; $('memberDialog').showModal(); } catch (err) { error(err); } };
$('engine').onchange = renderProviders; $('connection').onchange = renderProviders;
$('provider').onchange = () => { selectedProvider = $('provider').value; renderBindings(); }; $('binding').onchange = bindingChanged;
$('refreshModels').onclick = () => catalog().catch(error);
$('installRuntime').onclick = async () => {
  if (installingRuntime || verifyingBinding) return;
  const row = bindings.find(row => row.id === $('binding').value);
  if (!canInstallRuntime() || !desktop.runtimeEnsure) return;
  const target = { engine: $('engine').value, mode: $('connection').value, bindingId: row?.id };
  installingRuntime = target; updateBindingStatus();
  let failure;
  try {
    const result = await desktop.runtimeEnsure({ engine: target.engine, mode: target.mode });
    if (!result?.ok) throw new Error(result?.error || 'Installation failed.');
    if (result.canceled) throw new Error('Installation cancelled.');
    await catalog({ requireBinding: target.bindingId });
  } catch (err) { failure = err; }
  finally {
    installingRuntime = null;
    updateBindingStatus();
    if (failure) {
      $('bindingStatus').textContent = t(failure.message);
      $('installRuntime').textContent = t('Retry installation');
    } else if (target.bindingId && !bindings.some(row => row.id === target.bindingId)) {
      $('bindingStatus').textContent = t('This model or account changed. Refresh models and add the member again.');
    }
  }
};
$('verifyBinding').onclick = async () => {
  if (installingRuntime) return;
  if (verifyingBinding) {
    // The cancel command must not be swallowed by the button's own disabled
    // state or by a stale group. It only detaches this picker subscription.
    try { await call('cancel-verification', { bindingId: verifyingBinding }); }
    catch (err) { $('bindingStatus').textContent = t(err.message); }
    return;
  }
  const bindingId = $('binding').value;
  const sourceGroup = group?.id;
  verifyingBinding = bindingId; $('verifyBinding').textContent = t('Cancel verification'); $('bindingStatus').textContent = t('Verifying connection…');
  for (const id of ['engine', 'connection', 'provider', 'binding', 'refreshModels', 'saveMember']) $(id).disabled = true;
  try {
    const result = await call('verify-binding', { bindingId }); bindings = result.bindings; renderProviders();
    // A verification that finishes after the user switches groups must only
    // refresh the source group. Reloading the new group would overwrite its
    // authoritative snapshot and could cancel its pending state refresh.
    if (sourceGroup && group?.id === sourceGroup) await load(sourceGroup, true);
  } catch (err) { if (!verifyingBinding) return; $('bindingStatus').textContent = t(err.message); }
  finally {
    verifyingBinding = null; $('verifyBinding').textContent = t('Verify connection');
    updateMemberControls();
  }
};
$('memberDialog').addEventListener('close', () => { if (verifyingBinding) void call('cancel-verification', { bindingId: verifyingBinding }).catch(error); });
$('memberForm').onsubmit = async event => {
  event.preventDefault(); if (installingRuntime || verifyingBinding || $('saveMember').disabled) return;
  const id = group.id; $('saveMember').disabled = true;
  try { const result = await call('add-member', { id, name: $('memberName').value, bindingId: $('binding').value,
      identityPrompt: $('memberIdentityPrompt').value, canDelegate: $('memberCanDelegate').checked });
    if (group?.id === id) group = result.group; if (result.groups) groups = result.groups; $('memberDialog').close(); render(); }
  catch (err) { $('bindingStatus').textContent = t(err.message); }
  finally { $('saveMember').disabled = !bindings.some(row => row.id === $('binding').value && row.capability.supported !== false); }
};
$('identityForm').onsubmit = async event => {
  event.preventDefault(); if (!identityTarget || $('saveIdentity').disabled) return;
  const target = identityTarget; identitySaving = true; $('identityError').textContent = ''; updateIdentityState();
  try {
    const result = await call('set-identity', { id: target.groupId, participantId: target.memberId, identityPrompt: $('identityPrompt').value });
    if (group?.id === target.groupId && result.group.revision >= group.revision) group = result.group;
    if (result.groups) groups = result.groups;
    $('identityDialog').close(); render();
  } catch (err) { $('identityError').textContent = t(err.message); }
  finally { identitySaving = false; updateIdentityState(); }
};
$('identityDialog').addEventListener('cancel', event => { if (identitySaving) event.preventDefault(); });
$('identityDialog').addEventListener('close', () => {
  // The close event is queued; the user may already have reopened the editor.
  if ($('identityDialog').open) return;
  identityTarget = null;
  if (identityReturnFocus?.isConnected) identityReturnFocus.focus({ preventScroll: true });
  identityReturnFocus = null;
});
$('stopAll').onclick = () => mutate('stop', {}); $('replyMode').onchange = () => { if (group) { renderMembers(); rememberDraft(); } };
$('composer').onsubmit = async event => {
  event.preventDefault(); if (isSending() || rich.uploading || !group || (!$('message').value.trim() && !attachments.length)) return;
  const id = group.id, text = $('message').value, participantIds = [...selected], sentAttachments = [...attachments];
  // Reuse one intent for an unchanged submit. A lost IPC acknowledgement must
  // not turn the same question into a second host request, and an uncertain
  // send must keep the draft until the host confirms it.
  const prior = readIntent(id);
  const unchanged = prior?.action === 'send' && prior.text === text
    && JSON.stringify(prior.participantIds) === JSON.stringify(participantIds)
    && prior.mode === $('replyMode').value
    && JSON.stringify(prior.attachments || []) === JSON.stringify(sentAttachments.map(file => file.id));
  // Same intent may be retried after a lost acknowledgement, but an edited
  // request must allocate a fresh ID. The old ID can still belong to a host
  // request that already ran.
  const requestId = unchanged ? prior.requestId : crypto.randomUUID();
  saveIntent(id, { action: 'send', requestId, text, participantIds, mode: $('replyMode').value,
    attachments: sentAttachments.map(file => file.id) });
  rememberDraft(true);
  pendingSends.add(id); sendErrors.delete(id); resizeComposer(); renderMembers(); clearNotice();
  const quoted = replyTarget ? { replyToMessageId: replyTarget.id } : {};
  try { const result = await call('send', { id, requestId, text, participantIds, mode: $('replyMode').value, attachments: sentAttachments, ...quoted });
    // An intent must be cleared only after the matching public message exists.
    // A rejected or mismatched host result is not proof that nothing committed.
    const committed = Boolean(result.group?.messages?.some(message => message.requestId === requestId));
    if (committed) { clearIntent(id); replyTarget = null; renderReplyTarget(); }
    // Verification can finish after the user leaves. Settle only the source
    // draft, preserving anything they typed or attached while it was pending.
    const draft = group?.id === id ? { text: $('message').value, selected: [...selected], mode: $('replyMode').value, attachments } : readDraft(id);
    if (draft) {
      const next = { ...draft, text: draft.text === text ? '' : draft.text,
        attachments: draft.attachments.filter(file => !sentAttachments.some(sent => sent.id === file.id)) };
      storeDraft(id, next);
      if (group?.id === id) { $('message').value = next.text; attachments = normalizeAttachments(next.attachments); }
    }
    if (group?.id === id && result.group.revision >= group.revision) group = result.group;
    if (result.groups) groups = result.groups; render(); }
  catch (err) {
    sendErrors.set(id, err);
    // A committed request with a lost reply is reconciled on the next load;
    // an uncommitted one keeps the same ID for a deliberate resend.
    if (requestKey(group, requestId) && group?.id === id) clearIntent(id);
    if (group?.id === id) {
      // Stop can cancel admission before the host commits anything. Keep the
      // source text and attachments visible for the user's next decision.
      if (!requestKey(group, requestId) && !$('message').value && readDraft(id)?.text === text) {
        const draft = readDraft(id);
        $('message').value = draft.text;
        attachments = normalizeAttachments(draft.attachments || []);
        selected = new Set(draft.selected || []);
        composerEditor.sync(true);
      }
      error(err);
    }
  }
  finally { pendingSends.delete(id); resizeComposer(); renderMembers(); }
};
$('message').addEventListener('input', () => { resizeComposer(); rememberDraft(); });
window.addEventListener('beforeunload', () => rememberDraft(true));
for (const field of [$('message'), composerEditor.surface]) field.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault(); $('composer').requestSubmit();
});
const unsubscribe = desktop.onDiscussionEvent(event => {
  if (event.reason) failures.set(event.deliveryId, event.reason);
  if (!isVisible() || navigating) return;
  if (event.type === 'deleted') {
    groups = groups.filter(row => row.id !== event.discussionId);
    if (group?.id === event.discussionId) void discardGroup(event.discussionId, groups).catch(error);
    else renderGroups();
    return;
  }
  upsertGroup(event.summary);
  if (group?.id !== event.discussionId) { renderGroups(); return; }
  if (event.eventSeq && event.eventSeq < (group.eventSeq || 0)) return;
  if (event.type === 'answer') {
    const delivery = group.deliveries.find(row => row.id === event.deliveryId);
    if (delivery) {
      // Text deltas never replace an authoritative snapshot timer. A late
      // chunk for a terminal attempt is ignored instead of overwriting it.
      if (delivery.status === 'completed' || delivery.status === 'failed'
        || delivery.status === 'cancelled' || delivery.status === 'interrupted') return;
      delivery.partialText = event.text || '';
      clearTimeout(partialTimer);
      partialTimer = setTimeout(() => { if (isVisible() && !navigating) renderMessages(); }, 60);
      return;
    }
  }
  clearTimeout(refreshTimer); refreshTimer = setTimeout(async () => {
    if (!isVisible() || navigating) return;
    try { await load(group.id, true); }
    catch (err) { error(err); }
  }, 60);
});
function setSidebarOpen(open) {
  body.classList.toggle('sidebar-open', open); $('sidebarBackdrop').hidden = !open;
  $('sidebarToggle').setAttribute('aria-expanded', String(open));
  // Prevent keyboard focus entering the narrow-window drawer while closed.
  $('sidebar').inert = innerWidth <= 680 && !open;
}
$('sidebarToggle').onclick = () => { setSidebarOpen(!body.classList.contains('sidebar-open')); if (body.classList.contains('sidebar-open')) $('newGroup').focus(); };
$('sidebarBackdrop').onclick = () => { setSidebarOpen(false); $('sidebarToggle').focus(); };
root.addEventListener('keydown', event => {
  if (!isVisible()) return;
  if (event.key === 'Escape' && body.classList.contains('sidebar-open') && !root.querySelector('dialog[open]')) { setSidebarOpen(false); $('sidebarToggle').focus(); }
  if (shortcutBindings?.matches(event, 'home')) { event.preventDefault(); void desktop.switchMode('home'); }
});
let preferredSidebarWidth = null, sidebarDrag = null;
try { const width = JSON.parse(localStorage.getItem('camellia-chat-sidebar-width')); if (Number.isFinite(width) && width > 0) preferredSidebarWidth = width; } catch { /* optional preference */ }
function sidebarBounds() { return { min: 210, max: Math.max(210, Math.min(520, innerWidth - (innerWidth > 800 ? 540 : 320))) }; }
function updateSidebarWidth(width = preferredSidebarWidth) {
  const { min, max } = sidebarBounds();
  if (width === null) width = innerWidth <= 800 ? 210 : 260;
  const value = Math.round(Math.max(min, Math.min(max, width)));
  $('sidebar').style.setProperty('--sidebar-width', value + 'px');
  for (const [key, number] of Object.entries({ min, max, now: value })) $('sidebarResize').setAttribute('aria-value' + key, number);
  return value;
}
function saveSidebarWidth() { try { localStorage.setItem('camellia-chat-sidebar-width', JSON.stringify(preferredSidebarWidth)); } catch { /* optional preference */ } }
function finishSidebarResize() {
  if (!sidebarDrag) return;
  const { pointerId } = sidebarDrag; sidebarDrag = null; document.body.classList.remove('resizing-sidebar');
  if ($('sidebarResize').hasPointerCapture(pointerId)) $('sidebarResize').releasePointerCapture(pointerId);
  saveSidebarWidth();
}
$('sidebarResize').onpointerdown = event => {
  if (event.button !== 0 || !event.isPrimary || sidebarDrag) return;
  event.preventDefault(); sidebarDrag = { pointerId: event.pointerId, x: event.clientX, width: $('sidebar').getBoundingClientRect().width };
  $('sidebarResize').setPointerCapture(event.pointerId); $('sidebarResize').focus(); document.body.classList.add('resizing-sidebar');
};
$('sidebarResize').onpointermove = event => { if (sidebarDrag?.pointerId === event.pointerId) preferredSidebarWidth = updateSidebarWidth(sidebarDrag.width + event.clientX - sidebarDrag.x); };
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) $('sidebarResize').addEventListener(event, finishSidebarResize);
$('sidebarResize').onkeydown = event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault(); const bounds = sidebarBounds(), step = event.shiftKey ? 50 : 10;
  preferredSidebarWidth = updateSidebarWidth(event.key === 'Home' ? bounds.min : event.key === 'End' ? bounds.max
    : $('sidebar').getBoundingClientRect().width + (event.key === 'ArrowRight' ? step : -step)); saveSidebarWidth();
};
window.addEventListener('blur', finishSidebarResize);
window.addEventListener('resize', () => { closeGroupMenu(); finishSidebarResize(); updateSidebarWidth(); setSidebarOpen(false); resizeComposer(); });
updateSidebarWidth(); setSidebarOpen(false);
function applyContentWidth(value) {
  document.documentElement.style.setProperty('--content-width', ({ standard: '768px', wide: '1080px', full: 'none' })[value] || '768px');
  try { localStorage.setItem('camellia-chat-content-width', JSON.stringify(value)); } catch { /* optional preference */ }
  resizeComposer();
}
function applyAdvancedAnimations(value) {
  document.documentElement.dataset.advancedAnimations = value === false ? 'off' : 'on';
}
try { applyContentWidth(JSON.parse(localStorage.getItem('camellia-chat-content-width'))); } catch { /* use CSS default */ }
const unsubscribeWidth = desktop.onChatContentWidthChanged?.(applyContentWidth);
const unsubscribeAnimations = desktop.onAdvancedAnimationsChanged?.(applyAdvancedAnimations);
const unsubscribeRuntime = desktop.onRuntimeState?.(() => {
  if (!$('memberDialog').open || installingRuntime || verifyingBinding) return;
  clearTimeout(runtimeRefreshTimer);
  runtimeRefreshTimer = setTimeout(() => {
    if ($('memberDialog').open && !installingRuntime && !verifyingBinding) void catalog().catch(error);
  }, 60);
});
void desktop.workbenchSettings().then(settings => {
  if (!settings?.ok) return;
  applyContentWidth(settings.chatContentWidth);
  applyAdvancedAnimations(settings.advancedAnimations);
}).catch(error);
window.addEventListener('beforeunload', () => { cancelLatestScroll(); discussionReferenceSources.delete(cleanupReferences); conversationNavigation?.destroy(); rememberDraft(true); unsubscribe?.(); unsubscribeWidth?.(); unsubscribeAnimations?.(); unsubscribeRuntime?.(); clearTimeout(refreshTimer); clearTimeout(partialTimer); clearTimeout(runtimeRefreshTimer); });
window.addEventListener('camellia:language', () => { closeGroupMenu(); messageNodes.clear(); render(); if ($('memberDialog').open) renderProviders(); });
const ready = (async () => {
  await window.CamelliaI18n.ready;
  if (!embedded) {
    conversationNavigation = navigation.conversations({ container: $('conversationNavigation'), beforeNavigate: () => {
      if (rich.uploading) return false;
      return rememberDraft();
    }, error });
    $('newSessionBtn').onclick = () => conversationNavigation.create();
  }
})();
async function open({ id, group: requestedGroup, intent } = {}) {
  const request = ++navigationRequest;
  navigating = true;
  try {
    await ready;
    const requested = id || requestedGroup;
    let previous; try { previous = localStorage.getItem(selectedGroupKey); } catch { /* storage may be unavailable */ }
    const snapshot = (await call('list')).groups;
    if (request !== navigationRequest) return;
    groups = snapshot;
    if (requested && !groups.some(row => row.id === requested)) throw new Error('Discussion not found');
    if (groups.length) await load(requested || groups.find(row => row.id === previous)?.id || groups[0].id); else render();
    if (request !== navigationRequest) return;
    pendingNavigationIntent = () => {
      if (intent === 'create') newGroup();
      if (requested && ['rename', 'delete'].includes(intent)) {
        if ($('groupList').hidden) $('discussionNavigation').querySelector('.nav-section-toggle').click();
        const row = groups.find(row => row.id === requested);
        if (intent === 'rename') renameGroup(row); else confirmDeleteGroup(row);
      }
    };
    if (isVisible()) activate();
  } finally { if (request === navigationRequest) navigating = false; }
}
function activate() {
  render();
  // Embedded history loads while hidden, so position it again after revealing it.
  scrollToLatest();
  const intent = pendingNavigationIntent; pendingNavigationIntent = null;
  intent?.();
}
async function suspend() {
  if (rich.uploading || !rememberDraft() || !await rich.suspend()) return false;
  cancelLatestScroll();
  ++navigationRequest; ++loading;
  navigating = false;
  pendingNavigationIntent = null;
  closeGroupMenu();
  root.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
  return true;
}
if (!embedded) {
  const query = new URLSearchParams(location.search);
  void open({ group: query.get('group'), intent: query.get('intent') }).then(() => {
    if (query.has('group') || query.has('intent')) history.replaceState(null, '', location.pathname);
  }).catch(error);
}
return { ready, open, suspend, activate, error, get groupId() { return group?.id || null; } };
} };
if (document.body.classList.contains('discussion-workbench')) window.CamelliaDiscussions.create();
