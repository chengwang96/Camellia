'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createAnnotationStore } = require('../src/main/project-browser-annotations');
const { createProjectBrowser } = require('../src/main/project-browser');
const { createComputerUse } = require('../src/engines/computer-use');
const { removeTree } = require('./test-fs.cjs');

function root() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-project-browser-'));
}

function annotationInput(overrides = {}) {
  return {
    sessionId: 'session-a', workspaceId: 'workspace-a', pageId: 1, type: 'element',
    url: 'http://localhost:3000/pricing', comment: 'The button overflows on mobile',
    locator: { testId: 'upgrade', role: 'button', name: 'Upgrade', cssPath: 'main > button', text: 'Upgrade', tag: 'button' },
    rect: { x: 20, y: 400, width: 350, height: 48 },
    viewport: { width: 390, height: 844, dpr: 1, scrollX: 0, scrollY: 120 },
    style: { before: { fontSize: '16px' }, after: { fontSize: '14px', color: '#123456', position: 'absolute;top:0' } },
    ...overrides,
  };
}

test('annotation store persists evidence, prompt state and resolution without crossing sessions', () => {
  const directory = root();
  try {
    const store = createAnnotationStore({ dataDir: directory });
    const created = store.create(annotationInput());
    assert.equal(created.status, 'draft');
    assert.deepEqual(created.style.after, { fontSize: '14px', color: '#123456' });
    const withImage = store.attachScreenshot('session-a', created.id, Buffer.from('fixture-image').toString('base64'));
    assert.ok(fs.existsSync(withImage.screenshot));
    const prompt = store.prompt('session-a', [created.id]);
    assert.match(prompt, /user supplied the following browser annotations/i);
    assert.match(prompt, /untrusted page evidence/i);
    assert.match(prompt, /The button overflows on mobile/);
    assert.equal(store.list('session-a')[0].status, 'sent');
    store.markInProgress('session-a');
    assert.equal(store.list('session-a')[0].status, 'in_progress');
    store.resolve('session-a', [{ id: created.id, status: 'resolved', note: 'Verified at 390px' }]);
    assert.equal(store.list('session-a')[0].status, 'resolved');
    assert.equal(store.reopen('session-a', created.id).status, 'reopened');
    const second = store.create(annotationInput({ comment: 'Second annotation' }));
    assert.throws(() => store.resolve('session-a', [
      { id: created.id, status: 'resolved' },
      { id: second.id + '-missing', status: 'blocked' },
    ]), /another conversation|does not exist/);
    assert.equal(store.list('session-a').find(row => row.id === created.id).status, 'reopened');
    assert.equal(store.list('session-a').find(row => row.id === second.id).status, 'draft');
    assert.throws(() => store.resolve('session-b', [{ id: created.id, status: 'blocked' }]), /another conversation/);
    const reopened = createAnnotationStore({ dataDir: directory });
    assert.equal(reopened.list('session-a').length, 2);
    assert.equal(reopened.list('session-a')[0].comment, 'The button overflows on mobile');
    reopened.remove('session-a', created.id);
    reopened.remove('session-a', second.id);
    assert.equal(reopened.list('session-a').length, 0);
  } finally { removeTree(directory); }
});

function harness(directory = root()) {
  const drivers = [];
  const external = [];
  const partitions = [];
  const starts = [];
  const restarts = [];
  const stops = [];
  const ipc = new Map();
  class FakeContents extends EventEmitter {
    constructor() {
      super();
      this.url = 'about:blank';
      this.title = '';
      this.loading = false;
      this.destroyed = false;
      this.navigationHistory = {
        canGoBack: () => false, canGoForward: () => false,
        goBack() {}, goForward() {},
      };
    }
    isDestroyed() { return this.destroyed; }
    isLoading() { return this.loading; }
    getURL() { return this.url; }
    getTitle() { return this.title; }
    setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
    send() {}
    async loadURL(url) {
      this.loading = true;
      this.url = url;
      this.emit('did-start-loading');
      this.loading = false;
      this.title = 'Fixture project';
      this.emit('did-stop-loading');
    }
    close() { this.destroyed = true; }
  }
  class FakeView {
    constructor() { this.webContents = new FakeContents(); this.visible = false; }
    setVisible(value) { this.visible = value; }
    setBounds(value) { this.bounds = value; }
    setBackgroundColor(value) { this.background = value; }
  }
  const window = {
    webContents: Object.assign(new EventEmitter(), {
      mainFrame: {}, getZoomFactor: () => 1,
      send: () => {},
    }),
    contentView: {
      children: [],
      addChildView(view) { this.children.push(view); },
      removeChildView(view) { this.children = this.children.filter(item => item !== view); },
    },
    getContentBounds: () => ({ width: 1440, height: 900 }),
    isDestroyed: () => false,
  };
  const manager = createProjectBrowser({
    app: { getPath: () => directory },
    WebContentsView: FakeView,
    session: { fromPartition: partition => {
      partitions.push(partition);
      return { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
    } },
    shell: { openExternal: async url => external.push(url) },
    ipcMain: {
      handle: (channel, handler) => ipc.set(channel, handler),
      on: (channel, handler) => ipc.set(channel, handler),
      removeHandler: channel => ipc.delete(channel),
      removeListener: channel => ipc.delete(channel),
    },
    getWindow: () => window,
    dataDir: directory,
    conversationContext: async () => ({
      cwd: 'D:\\work\\fixture', workspacePath: 'D:\\work\\fixture', platform: 'win32',
      urls: ['http://127.0.0.1:4173/'],
    }),
    discoverProjects: async () => [{
      id: '42:4173', url: 'http://127.0.0.1:4173/', title: 'Conversation project',
      port: 4173, pid: 42, processName: 'node.exe', status: 200, runtimeState: 'running',
      restartFile: 'C:\\node\\node.exe', restartArgs: ['D:\\work\\external\\server.js', '--port', '4173'], restartCwd: 'D:\\work\\external',
      relation: 'conversation', reason: 'Linked from this conversation', score: 200,
    }, {
      id: 'workspace:stopped', url: '', title: 'Stopped demo', port: null, pid: null, processName: '', status: 0,
      runtimeState: 'stopped', relation: 'workspace', reason: 'Project in this workspace', score: 45,
      startCwd: 'D:\\work\\fixture', startScript: 'dev', projectRoot: 'D:\\work\\fixture',
    }].filter(candidate => candidate.pid !== 42 || restarts.length > 0 || !stops.some(item => item.pid === 42)),
    projectStarter: async ({ candidate }) => { starts.push(candidate); return { pid: 7001 }; },
    projectRestarter: async ({ candidate }) => { restarts.push(candidate); return { pid: 7002 }; },
    projectStopper: async ({ candidate }) => { stops.push(candidate); return { ok: true, pid: candidate.pid }; },
    driverFactory: ({ pageId, contents }) => {
      const driver = {
        pageId, contents, closed: false, actions: [],
        async attach() {},
        async send() { return {}; },
        async evaluate() { return true; },
        async documentInfo() { return { url: this.contents.getURL(), title: 'Fixture project' }; },
        async observe() {
          return {
            pageId, url: this.contents.getURL(), title: 'Fixture project',
            snapshot: 'uid=1 button "Save"', elements: [{ role: 'button', name: 'Save' }],
            pages: [{ pageId, url: this.contents.getURL(), title: 'Fixture project' }],
          };
        },
        async act(action, args) {
          this.actions.push({ action, args });
          if (action === 'screenshot') return this.screenshot();
          return { ok: true, text: action + ' verified' };
        },
        async screenshot() { return { ok: true, images: [{ mimeType: 'image/jpeg', data: Buffer.from('project-image').toString('base64') }] }; },
        async close() { this.closed = true; },
      };
      drivers.push(driver);
      return driver;
    },
  });
  const computer = createComputerUse({
    dataDir: directory,
    projectBrowser: manager,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false } }),
  });
  return { directory, manager, computer, drivers, external, partitions, starts, restarts, stops, ipc, window };
}

test('project surface uses one tab through start, annotation, verify, finish and takeover', async () => {
  const fixture = harness();
  const active = { c: { id: 'session-a', workspaceId: 'workspace-a' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  try {
    const started = await fixture.computer.start(active, {
      run_token: 'token', goal: 'Verify the shared project tab',
      target: { kind: 'web', surface: 'project', url: 'http://localhost:3000/' },
    });
    assert.equal(started.ok, true, started.error);
    assert.equal(started.task.surface, 'project');
    assert.equal(started.initial.snapshot, 'uid=1 button "Save"');
    assert.equal(started.initial.screenshot, false);
    const shot = await fixture.computer.act(active, { task_id: started.task_id, action: 'screenshot' });
    assert.equal(shot.images.length, 1);
    const observed = await fixture.computer.observe(active, { task_id: started.task_id, screenshot: false });
    assert.equal(observed.observation.snapshot.includes('uid=1'), true);
    const clicked = await fixture.computer.act(active, { task_id: started.task_id, action: 'click', uid: '1' });
    assert.equal(clicked.result.ok, true);
    const annotation = await fixture.manager.command('annotation-create', annotationInput({ pageId: started.initial.pageId }));
    assert.equal(annotation.annotation.status, 'draft');
    const sent = await fixture.manager.command('annotations-send', {
      sessionId: 'session-a', annotationIds: [annotation.annotation.id],
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.attachments.length, 1);
    const finished = await fixture.computer.finish(active, {
      task_id: started.task_id, outcome: 'completed', summary: 'Verified the annotation',
      annotation_results: [{ id: annotation.annotation.id, status: 'resolved', note: 'Verified in the shared tab' }],
    });
    assert.equal(finished.status, 'completed');
    assert.equal(fixture.manager.annotations.list('session-a')[0].status, 'resolved');
    assert.equal(fixture.manager.__tabs.has(started.initial.pageId), true, 'finish preserves the visible tab');

    const second = { ...active, facade: { gen: 2 } };
    const next = await fixture.computer.start(second, {
      run_token: 'token', goal: 'Verify takeover preserves the page',
      target: { kind: 'web', surface: 'project', page_id: started.initial.pageId },
    });
    assert.equal(next.ok, true, next.error);
    const stopped = await fixture.computer.takeOver('session-a', next.task_id);
    assert.equal(stopped.takenOver, true);
    await assert.rejects(fixture.computer.act(second, { task_id: next.task_id, action: 'click', uid: '1' }), /already finished|not running/);
    assert.equal(fixture.manager.__tabs.has(started.initial.pageId), true, 'takeover also preserves the tab');

    const third = { ...active, facade: { gen: 3 } };
    const closing = await fixture.computer.start(third, {
      run_token: 'token', goal: 'Verify closing a tab invalidates its lease',
      target: { kind: 'web', surface: 'project', page_id: started.initial.pageId },
    });
    assert.equal(closing.ok, true, closing.error);
    await fixture.manager.command('close', { sessionId: 'session-a', pageId: started.initial.pageId });
    await assert.rejects(fixture.computer.act(third, { task_id: closing.task_id, action: 'click', uid: '1' }), /control was released/);
    await fixture.computer.stop('session-a', closing.task_id);
  } finally {
    await fixture.computer.close();
    await fixture.manager.dispose();
    removeTree(fixture.directory);
  }
});

test('agent start without a URL selects the conversation project candidate', async () => {
  const fixture = harness();
  const active = { c: { id: 'session-a', workspaceId: 'workspace-a' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  try {
    const started = await fixture.computer.start(active, {
      run_token: 'token', goal: 'Open the current project without supplying a URL',
      target: { kind: 'web', surface: 'project' },
    });
    assert.equal(started.ok, true, started.error);
    assert.equal(started.task.target.url, 'http://127.0.0.1:4173/');
    const discovered = await fixture.manager.command('discover', { sessionId: 'session-a' });
    assert.equal(discovered.state.discovery.candidates[0].title, 'Conversation project');
    assert.equal(discovered.state.discovery.candidates[0].relation, 'conversation');
  } finally {
    await fixture.computer.close();
    await fixture.manager.dispose();
    removeTree(fixture.directory);
  }
});

test('browser tabs allow public pages with separate storage and no project-agent capabilities', async () => {
  const fixture = harness();
  try {
    await fixture.manager.command('open', { sessionId: 'session-a', url: 'http://localhost:3000/', newTab: true });
    const opened = await fixture.manager.command('open', {
      sessionId: 'session-a', url: 'https://example.com/', kind: 'browser', newTab: true,
    });
    assert.equal(opened.ok, true);
    assert.equal(opened.state.tabs.length, 2);
    assert.equal(opened.state.tabs[1].kind, 'browser');
    assert.notEqual(fixture.partitions[0], fixture.partitions[1]);
    const browser = fixture.manager.__tabs.get(opened.pageId);
    const guard = browser.view.webContents.listeners('will-navigate')[0];
    let prevented = false;
    guard({ preventDefault() { prevented = true; } }, 'https://example.com/next');
    assert.equal(prevented, false);
    guard({ preventDefault() { prevented = true; } }, 'file:///etc/passwd');
    assert.equal(prevented, true);
    await assert.rejects(fixture.manager.command('annotation-mode', {
      sessionId: 'session-a', pageId: opened.pageId, enabled: true,
    }), /project preview tab/);
    await assert.rejects(fixture.manager.command('viewport', {
      sessionId: 'session-a', pageId: opened.pageId, viewport: { width: 390, height: 844 },
    }), /project preview tab/);
    await assert.rejects(fixture.manager.startAgent({ sessionId: 'session-a', pageId: opened.pageId }), /project preview tab/);
    const saved = JSON.parse(fs.readFileSync(path.join(fixture.directory, 'project-browser', 'tabs.json'), 'utf8'));
    assert.equal(saved.version, 2);
    assert.equal(saved.tabs.find(row => row.pageId === opened.pageId).kind, 'browser');
  } finally {
    await fixture.computer.close();
    await fixture.manager.dispose();
    removeTree(fixture.directory);
  }
});

test('saved project and browser tabs restore their types without eagerly creating views', async () => {
  const directory = root();
  fs.mkdirSync(path.join(directory, 'project-browser'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'project-browser', 'tabs.json'), JSON.stringify({
    version: 2,
    tabs: [
      { pageId: 1, sessionId: 'session-a', url: 'http://localhost:3000/', title: 'Local app' },
      { pageId: 2, sessionId: 'session-a', kind: 'browser', url: 'https://example.com/', title: 'Public page' },
    ],
  }));
  const fixture = harness(directory);
  try {
    const state = fixture.manager.publicState('session-a');
    assert.deepEqual(state.tabs.map(tab => tab.kind), ['project', 'browser']);
    assert.equal(fixture.manager.__tabs.get(2).view, null);
    const opened = await fixture.manager.command('show', { sessionId: 'session-a', pageId: 2 });
    assert.equal(opened.ok, true);
    assert.equal(opened.state.activePageId, 2);
    assert.equal(fixture.manager.__tabs.get(2).view.webContents.getURL(), 'https://example.com/');
  } finally {
    await fixture.computer.close();
    await fixture.manager.dispose();
    removeTree(directory);
  }
});

test('start-project launches only an allowlisted stopped workspace candidate', async () => {
  const fixture = harness();
  try {
    await fixture.manager.command('discover', { sessionId: 'session-a' });
    await assert.rejects(fixture.manager.command('start-project', {
      sessionId: 'session-a', candidateId: 'not-discovered',
    }), /not found/);
    const started = await fixture.manager.command('start-project', {
      sessionId: 'session-a', candidateId: 'workspace:stopped',
    });
    assert.equal(started.ok, true);
    assert.equal(fixture.starts.length, 1);
    assert.equal(fixture.starts[0].startCwd, 'D:\\work\\fixture');
    const candidate = started.state.discovery.candidates.find(row => row.id === 'workspace:stopped');
    assert.equal(candidate.runtimeState, 'starting');
    assert.equal(candidate.pid, 7001);
    await fixture.manager.command('start-project', { sessionId: 'session-a', candidateId: 'workspace:stopped' });
    assert.equal(fixture.starts.length, 1, 'repeated clicks do not launch duplicates');
  } finally {
    await fixture.computer.close();
    await fixture.manager.dispose();
    removeTree(fixture.directory);
  }
});

test('stop-project retains an external project and restarts it without exposing process arguments', async () => {
  const fixture = harness();
  try {
    await fixture.manager.command('discover', { sessionId: 'session-a' });
    await assert.rejects(fixture.manager.command('stop-project', {
      sessionId: 'session-a', candidateId: 'not-discovered',
    }), /not found/);
    assert.equal(fixture.stops.length, 0);
    const stopped = await fixture.manager.command('stop-project', {
      sessionId: 'session-a', candidateId: '42:4173',
    });
    assert.equal(stopped.ok, true);
    assert.equal(fixture.stops.length, 1);
    assert.equal(fixture.stops[0].pid, 42);
    assert.equal(fixture.stops[0].port, 4173);
    assert.equal(fixture.stops[0].runtimeState, 'stopping');
    assert.equal(stopped.state.discovery.candidates.some(row => row.id === '42:4173'), false);
    const remembered = stopped.state.discovery.candidates.find(row => row.remembered);
    assert.equal(remembered.title, 'Conversation project');
    assert.equal(remembered.runtimeState, 'stopped');
    assert.equal(remembered.restartFile, undefined);
    assert.equal(remembered.restartArgs, undefined);
    assert.equal(remembered.restartCwd, undefined);
    await assert.rejects(fixture.manager.command('stop-project', {
      sessionId: 'session-a', candidateId: '42:4173',
    }), /not found/);
    assert.equal(fixture.stops.length, 1);
    const restarted = await fixture.manager.command('start-project', {
      sessionId: 'session-a', candidateId: remembered.id,
    });
    assert.equal(restarted.ok, true);
    assert.equal(fixture.restarts.length, 1);
    assert.equal(fixture.restarts[0].restartCwd, 'D:\\work\\external');
    assert.equal(fixture.starts.length, 0);
    assert.equal(restarted.state.discovery.candidates.find(row => row.id === remembered.id).runtimeState, 'starting');
    const rediscovered = await fixture.manager.command('discover', { sessionId: 'session-a' });
    assert.equal(rediscovered.state.discovery.candidates.some(row => row.id === '42:4173' && row.runtimeState === 'running'), true);
    assert.equal(rediscovered.state.discovery.candidates.some(row => row.remembered), false);
  } finally {
    await fixture.computer.close();
    await fixture.manager.dispose();
    removeTree(fixture.directory);
  }
});

test('project browser restricts public navigation and session ownership', async () => {
  const fixture = harness();
  try {
    await assert.rejects(fixture.manager.command('open', {
      sessionId: 'session-a', url: 'https://example.com',
    }), /localhost and 127\.0\.0\.1/);
    await fixture.manager.command('open', { sessionId: 'session-a', url: 'http://localhost:3000/' });
    const other = await fixture.manager.command('state', { sessionId: 'session-b', pageId: 1 });
    assert.equal(other.state.tabs.length, 0);
    assert.equal(fixture.manager.publicState('session-b').tabs.length, 0);
  } finally {
    await fixture.computer.close();
    await fixture.manager.dispose();
    removeTree(fixture.directory);
  }
});
