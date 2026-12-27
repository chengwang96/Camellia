"""Exercise project-preview navigation, annotation composer and responsive layout."""
import ast
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


repo = Path(__file__).resolve().parents[1]
preview = repo / 'dist/ui-preview'
preview.mkdir(parents=True, exist_ok=True)
source = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
scope = {'__file__': str(repo / 'tests/shared-chat-ui.py')}
for statement in source.body:
    if isinstance(statement, ast.With):
        break
    exec(compile(ast.Module(body=[statement], type_ignores=[]), '<fixture>', 'exec'), scope)
bridge = scope['bridge']
bridge += r"""(() => {
  window.projectCommands = [];
  window.projectState = {
    ok:true, visible:false, sessionId:'shared-fixture', activePageId:1, agentControlled:false,
    tabs:[{pageId:1,kind:'project',url:'http://localhost:3000/',title:'Fixture project',loading:false,error:'',
      canGoBack:false,canGoForward:false,viewport:null}], annotations:[],
    discovery:{candidates:[{id:'42:4173',url:'http://127.0.0.1:4173/',title:'Conversation project',
      port:4173,pid:42,processName:'node.exe',status:200,runtimeState:'running',relation:'conversation',
      reason:'Linked from this conversation',score:200},
      {id:'workspace:stopped',url:'',title:'Stopped demo',port:null,pid:null,processName:'',status:0,runtimeState:'stopped',
        relation:'workspace',reason:'Project in this workspace',score:45,startCwd:'D:/work/stopped',startScript:'dev'}],scanning:false,lastRunAt:0,error:''}};
  window.projectPublicState = () => ({ok:true,state:JSON.parse(JSON.stringify(window.projectState))});
  window.dshDesktop.projectBrowserCommand = async (action, payload) => {
    window.projectCommands.push({action,payload});
    const state = window.projectState;
    if (action === 'state' || action === 'discover') return window.projectPublicState();
    if (action === 'start-project') {
      const candidate = state.discovery.candidates.find(item => item.id === payload.candidateId);
      if (candidate) { candidate.runtimeState = 'starting'; candidate.pid = 12345; }
      return {ok:true,...window.projectPublicState()};
    }
    if (action === 'stop-project') {
      const candidate = state.discovery.candidates.find(item => item.id === payload.candidateId);
      if (candidate) candidate.runtimeState = 'stopping';
      return {ok:true,...window.projectPublicState()};
    }
    if (action === 'hide') { state.visible = false; return {ok:true}; }
    if (action === 'bounds') return {ok:true};
    if (action === 'annotation-mode') return {ok:true};
    if (action === 'open' || action === 'show' || action === 'select') {
      state.visible = true;
      if (action === 'select') state.activePageId = payload.pageId;
      if (action === 'open' && payload.newTab) {
        const pageId = Math.max(0, ...state.tabs.map(tab => tab.pageId)) + 1;
        state.tabs.push({pageId,kind:payload.kind || 'project',url:payload.url,title:payload.kind === 'browser' ? 'Example browser' : 'Second project',
          loading:false,error:'',canGoBack:false,canGoForward:false,viewport:null});
        state.activePageId = pageId;
      } else if (payload.url) {
        const tab = state.tabs.find(row => row.pageId === state.activePageId) || state.tabs[0];
        tab.url = payload.url;
        state.activePageId = tab.pageId;
      }
      const tab = state.tabs.find(row => row.pageId === state.activePageId) || state.tabs[0];
      return {ok:true,...window.projectPublicState(),pageId:tab?.pageId,url:tab?.url};
    }
    if (action === 'close') {
      state.tabs = state.tabs.filter(row => row.pageId !== payload.pageId);
      state.activePageId = state.tabs[0]?.pageId || null;
      return {ok:true,...window.projectPublicState()};
    }
    if (action === 'viewport') {
      state.tabs[0].viewport = payload.viewport;
      return {ok:true,...window.projectPublicState()};
    }
    if (action === 'annotation-create') {
      const annotation = {
        id:'annotation-ui-1', sessionId:payload.sessionId, pageId:payload.pageId, type:payload.type,
        url:payload.url, comment:payload.comment, locator:payload.locator, rect:payload.rect,
        viewport:payload.viewport, style:payload.style, screenshot:'C:/fixture/annotation-ui-1.jpg',
        status:'draft', note:'', createdAt:Date.now(), updatedAt:Date.now(),
      };
      state.annotations = [annotation];
      return {ok:true,annotation};
    }
    if (action === 'annotation-remove') {
      state.annotations = state.annotations.filter(row => row.id !== payload.annotationId);
      return {ok:true};
    }
    if (action === 'annotation-reopen') {
      const row = state.annotations.find(row => row.id === payload.annotationId);
      if (row) row.status = 'reopened';
      return {ok:true,annotation:row};
    }
    if (action === 'annotations-send') {
      state.annotations.forEach(row => { if (payload.annotationIds.includes(row.id)) row.status = 'sent'; });
      return {ok:true,prompt:'User browser annotations: fix the mobile button overflow',
        attachments:['C:/fixture/annotation-ui-1.jpg'],annotations:state.annotations};
    }
    return {ok:true,...window.projectPublicState()};
  };
  window.dshDesktop.onProjectBrowserState = fn => { window.receiveProjectState = fn; return () => {}; };
  window.dshDesktop.onProjectBrowserSelection = fn => { window.receiveProjectSelection = fn; return () => {}; };
})();"""


def assert_tab_centers(page):
    offsets = page.locator('.workspace-tab').evaluate_all("""tabs => tabs.map(tab => {
      const icon = tab.querySelector('.workspace-tab-icon').getBoundingClientRect();
      const title = tab.querySelector('.workspace-tab-title').getBoundingClientRect();
      return Math.abs((icon.y + icon.height / 2) - (title.y + title.height / 2));
    })""")
    assert offsets and max(offsets) <= 1, offsets


def assert_file_action_centers(page):
    metrics = page.locator('#fileViewerReveal, #fileViewerExternal').evaluate_all("""buttons => buttons.map(button => {
      const box = button.getBoundingClientRect();
      const icon = button.querySelector('svg').getBoundingClientRect();
      const style = getComputedStyle(button);
      return {id:button.id, dx:(icon.x + icon.width / 2) - (box.x + box.width / 2),
        dy:(icon.y + icon.height / 2) - (box.y + box.height / 2), padding:style.padding,
        width:box.width, height:box.height, iconDisplay:getComputedStyle(button.querySelector('svg')).display};
    })""")
    for metric in metrics:
        assert abs(metric['dx']) <= 1 and abs(metric['dy']) <= 1, metrics


def close_tab(tab):
    tab.hover()
    close = tab.locator('.workspace-tab-close')
    expect(close).to_be_visible()
    bounds = close.bounding_box()
    assert bounds and bounds['width'] >= 30 and bounds['height'] >= 30, bounds
    close.click()


def check(browser, width, height):
    page = browser.new_page(viewport={'width': width, 'height': height}, reduced_motion='reduce')
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex&conversation=shared-fixture',
              wait_until='networkidle')
    page.wait_for_function('uiReady && !loadingSession')
    page.locator('#projectBrowserToggle').click()
    expect(page.locator('#projectLauncher')).to_be_visible()
    expect(page.locator('#projectBrowserPanel')).to_be_hidden()
    assert page.evaluate("document.querySelector('.main').classList.contains('has-project-panel')")
    expect(page.locator('#chatScroll')).to_have_css('margin-right', '472px' if width == 1440 else '0px')
    expect(page.locator('#projectLauncherUrl')).to_have_value('http://localhost:3000/')
    placements = page.evaluate("""() => {
      const panels = ['projectLauncher', 'workPanel', 'contextPanel'].map(id => document.getElementById(id));
      const previous = panels.map(panel => ({hidden:panel.hidden, open:panel.classList.contains('is-open')}));
      panels.forEach(panel => { panel.hidden = false; panel.classList.add('is-open'); });
      const main = document.querySelector('.main').getBoundingClientRect();
      const expectedTop = main.top + document.querySelector('.main-header').offsetHeight + 8;
      const rows = Object.fromEntries(panels.map(panel => {
        const rect = panel.getBoundingClientRect();
        return [panel.id, {top:rect.top, right:rect.right, width:rect.width}];
      }));
      panels.forEach((panel, index) => {
        panel.hidden = previous[index].hidden;
        panel.classList.toggle('is-open', previous[index].open);
      });
      return {rows, expectedTop};
    }""")
    for panel, bounds in placements['rows'].items():
        assert abs(bounds['top'] - placements['expectedTop']) <= 1, (panel, placements)
        assert abs(bounds['right'] - placements['rows']['workPanel']['right']) <= 1, (panel, placements)
        assert abs(bounds['width'] - placements['rows']['workPanel']['width']) <= 1, (panel, placements)
    page.screenshot(path=str(preview / f'project-launcher-{width}x{height}.png'), animations='disabled')
    page.locator('#projectLauncherUrl').press('Escape')
    expect(page.locator('#projectLauncher')).to_be_hidden()
    expect(page.locator('#projectBrowserToggle')).to_be_focused()
    page.locator('#projectBrowserToggle').click()
    page.locator('#workPanelToggle').click()
    expect(page.locator('#workPanel')).to_be_visible()
    expect(page.locator('#projectLauncher')).to_be_hidden()
    assert page.evaluate("document.querySelector('.main').classList.contains('has-work-panel')")
    assert not page.evaluate("document.querySelector('.main').classList.contains('has-project-panel')")
    page.locator('#contextToggle').click()
    expect(page.locator('#contextPanel')).to_be_visible()
    expect(page.locator('#workPanel')).to_be_hidden()
    assert page.evaluate("document.querySelector('.main').classList.contains('has-context-panel')")
    assert not page.evaluate("document.querySelector('.main').classList.contains('has-work-panel')")
    page.locator('#contextPanelClose').focus()
    page.keyboard.press('Escape')
    expect(page.locator('#contextPanel')).to_be_hidden()
    expect(page.locator('#contextToggle')).to_be_focused()
    page.locator('#projectBrowserToggle').click()
    if width == 1440:
        page.set_viewport_size({'width': 960, 'height': height})
        expect(page.locator('#projectLauncher')).to_be_hidden()
        page.set_viewport_size({'width': width, 'height': height})
        page.locator('#projectBrowserToggle').click()
    expect(page.locator('#projectLauncher')).to_be_visible()
    expect(page.locator('#projectLauncherRefresh')).to_have_text('')
    expect(page.locator('#projectLauncherRefresh svg')).to_be_visible()
    page.evaluate("window.CamelliaProjectPreview.__test.getState().discovery.scanning = true; window.CamelliaProjectPreview.__test.render()")
    expect(page.locator('#projectLauncherStatus')).to_have_text('')
    expect(page.locator('#projectLauncherRefresh')).to_have_attribute('aria-busy', 'true')
    assert page.evaluate("document.querySelector('#projectLauncherRefresh').classList.contains('is-refreshing')")
    page.evaluate("window.CamelliaProjectPreview.__test.getState().discovery.scanning = false; window.CamelliaProjectPreview.__test.render()")
    expect(page.locator('#projectLauncherList .project-discovery-item')).to_have_count(2)
    expect(page.locator('#projectLauncherList .project-runtime-status.is-running')).to_have_text('Running')
    expect(page.locator('#projectLauncherList .project-runtime-status.is-running')).to_have_attribute('title', 'Running · HTTP 200')
    stopped = page.locator('#projectLauncherList .project-discovery-item.is-stopped')
    expect(stopped).to_contain_text('Stopped demo')
    expect(stopped.locator('.project-runtime-status')).to_have_text('Stopped')
    assert not page.evaluate("projectCommands.some(row => row.action === 'start-project')")
    stopped.locator('.project-discovery-start').click()
    expect(page.locator('#projectLauncherList .project-runtime-status.is-starting')).to_have_text('Starting…')
    starting = page.locator('#projectLauncherList .project-discovery-item.is-starting')
    expect(starting.locator('.project-discovery-start')).to_have_count(0)
    assert starting.inner_text().count('Starting…') == 1
    assert page.evaluate("projectCommands.filter(row => row.action === 'start-project').length === 1")
    running = page.locator('#projectLauncherList .project-discovery-item.is-running')
    expect(running.locator('.project-discovery-stop')).to_have_text('Stop')
    expect(running.locator('.project-discovery-stop')).to_have_attribute('title', 'Stop project')
    running.locator('.project-discovery-stop').click()
    expect(page.locator('#projectLauncherList .project-runtime-status.is-stopping')).to_have_text('Stopping…')
    expect(page.locator('#projectLauncherList .project-discovery-stop')).to_have_count(0)
    stopping = page.locator('#projectLauncherList .project-discovery-item.is-stopping')
    expect(stopping.locator('.project-discovery-start')).to_have_count(0)
    assert stopping.inner_text().count('Stopping…') == 1
    if width == 390:
        page.screenshot(path=str(preview / 'project-launcher-stopping-390x844.png'), animations='disabled')
    assert page.evaluate("projectCommands.filter(row => row.action === 'stop-project').length === 1")
    assert not page.evaluate("projectCommands.some(row => row.action === 'open' && row.payload.url === 'http://127.0.0.1:4173/')")
    page.evaluate("""() => {
      const candidate = window.CamelliaProjectPreview.__test.getState().discovery.candidates.find(row => row.id === '42:4173');
      candidate.runtimeState = 'stopped';
      candidate.remembered = true;
      candidate.pid = null;
      window.CamelliaProjectPreview.__test.render();
    }""")
    remembered = page.locator('#projectLauncherList [data-project-url="http://127.0.0.1:4173/"]')
    expect(remembered.locator('.project-runtime-status')).to_have_text('Stopped')
    expect(remembered.locator('.project-discovery-start')).to_have_text('Start')
    if width == 390:
        page.screenshot(path=str(preview / 'project-launcher-stopped-390x844.png'), animations='disabled')
    remembered.locator('.project-discovery-start').click()
    expect(remembered.locator('.project-runtime-status')).to_have_text('Starting…')
    expect(remembered.locator('.project-discovery-start')).to_have_count(0)
    assert remembered.inner_text().count('Starting…') == 1
    assert page.evaluate("projectCommands.filter(row => row.action === 'start-project').length === 2")
    page.evaluate("""() => {
      const candidate = window.CamelliaProjectPreview.__test.getState().discovery.candidates.find(row => row.id === '42:4173');
      candidate.runtimeState = 'running';
      window.CamelliaProjectPreview.__test.render();
    }""")
    page.locator('#projectLauncherList .project-discovery-item.is-running .project-discovery-summary').click()
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    expect(page.locator('#projectLauncher')).to_be_hidden()
    expect(page.locator('#projectBrowserUrl')).to_have_value('http://127.0.0.1:4173/')
    assert page.evaluate("projectCommands.some(row => row.action === 'open' && row.payload.url === 'http://127.0.0.1:4173/')")
    page.locator('#projectBrowserUrl').fill('http://127.0.0.1:5173/')
    page.locator('#projectBrowserOpen').click()
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    expect(page.locator('#projectBrowserHome')).to_be_hidden()
    assert page.evaluate("projectCommands.some(row => row.action === 'open' && row.payload.url === 'http://127.0.0.1:5173/')")
    assert page.locator('#projectBrowserPanel').evaluate("node => node.parentElement.classList.contains('app')")
    for button_id, panel_id, close_id in [
        ('projectBrowserToggle', 'projectLauncher', 'projectLauncherUrl'),
        ('workPanelToggle', 'workPanel', 'workPanelClose'),
        ('contextToggle', 'contextPanel', 'contextPanelClose'),
    ]:
        page.evaluate("id => document.getElementById(id).click()", button_id)
        expect(page.locator('#' + panel_id)).to_be_visible()
        expect(page.locator('#projectBrowserPanel')).to_be_visible()
        if panel_id == 'projectLauncher':
            page.locator('#projectLauncherUrl').press('Escape')
        else:
            page.locator('#' + close_id).focus()
            page.keyboard.press('Escape')
        expect(page.locator('#' + panel_id)).to_be_hidden()
        expect(page.locator('#projectBrowserPanel')).to_be_visible()
    page.locator('#projectBrowserClose').click()
    expect(page.locator('#projectBrowserPanel')).to_be_hidden()
    page.evaluate("""() => {
      const image = document.createElement('img');
      image.className = 'chat-inline-image';
      image.dataset.chatFile = 'C:/fixture/chart.png';
      image.alt = 'Agent chart';
      image.tabIndex = 0;
      image.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="steelblue"/></svg>');
      const host = document.querySelector('.turn .bubble.md') || document.querySelector('#chat .md');
      if (host) host.append(image);
      else {
        const bubble = document.createElement('div');
        bubble.className = 'bubble md';
        bubble.append(image);
        document.querySelector('#chat').append(bubble);
      }
    }""")
    page.locator('.chat-inline-image').click()
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    expect(page.locator('#projectLauncher')).to_be_hidden()
    expect(page.locator('#fileViewer')).to_be_visible()
    expect(page.locator('#fileViewerMeta')).to_be_hidden()
    assert_file_action_centers(page)
    if width == 390:
        page.locator('.file-viewer-actions').screenshot(path=str(preview / 'file-preview-actions-390.png'), animations='disabled')
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(1)
    workspace_bounds = page.locator('#projectBrowserPanel').bounding_box()
    assert abs(workspace_bounds['height'] - height) <= 1, workspace_bounds
    assert abs(workspace_bounds['y']) <= 1, workspace_bounds
    expect(page.locator('#fileViewerClose')).to_be_hidden()
    active_tab = page.locator('.workspace-tab.is-active')
    active_close = active_tab.locator('.workspace-tab-close')
    expect(active_close).to_be_hidden()
    rest_bounds = active_tab.bounding_box()
    close_bounds = active_close.bounding_box()
    assert close_bounds['width'] >= 30 and close_bounds['height'] >= 30, close_bounds
    if width == 390:
        page.locator('#projectBrowserClose').screenshot(path=str(preview / 'project-workspace-close-390.png'), animations='disabled')
        page.locator('#projectBrowserTabs').screenshot(path=str(preview / 'project-tabs-rest-390.png'), animations='disabled')
    active_tab.hover()
    expect(active_close).to_be_visible()
    assert abs(active_tab.bounding_box()['width'] - rest_bounds['width']) <= 1
    if width == 390:
        page.locator('#projectBrowserTabs').screenshot(path=str(preview / 'project-tabs-hover-390.png'), animations='disabled')
    active_close.click()
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(0)
    page.evaluate("window.CamelliaProjectPreview.openFile('C:/fixture/readme.md')")
    expect(page.locator('#fileViewer')).to_be_visible()
    expect(page.locator('#projectBrowserNav')).to_be_hidden()
    expect(page.locator('#projectBrowserTools')).to_be_hidden()
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(1)
    page.evaluate("window.CamelliaProjectPreview.openFile('C:/fixture/other.md')")
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(2)
    expect(page.locator('.workspace-tab[data-kind="project"][data-id="1"]')).to_have_count(1)
    assert_tab_centers(page)
    page.locator('.workspace-tab[data-kind="file"]').first.locator('.workspace-tab-label').click()
    expect(page.locator('#fileViewer')).to_be_visible()
    page.locator('.workspace-tab[data-kind="project"][data-id="1"]').locator('.workspace-tab-label').click()
    expect(page.locator('#fileViewer')).to_be_hidden()
    expect(page.locator('#projectBrowserNav')).to_be_visible()
    expect(page.locator('#projectBrowserTools')).to_be_visible()
    page.locator('.workspace-tab[data-kind="file"]').first.locator('.workspace-tab-label').click()
    expect(page.locator('#fileViewer')).to_be_visible()
    page.screenshot(path=str(preview / f'project-workspace-{width}x{height}.png'), animations='disabled')
    page.evaluate("window.CamelliaProjectPreview.openFile('C:/fixture/middle.md')")
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(3)
    page.locator('.workspace-tab[data-kind="file"]').last.click(button='middle')
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(2)
    close_tab(page.locator('.workspace-tab[data-kind="file"]').first)
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(1)
    page.locator('.workspace-tab[data-kind="file"]').first.locator('.workspace-tab-label').click()
    expect(page.locator('#fileViewerClose')).to_be_hidden()
    close_tab(page.locator('.workspace-tab.is-active'))
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(0)
    page.evaluate("""() => {
      const artifact = document.createElement('button');
      artifact.className = 'artifact-file';
      artifact.dataset.path = 'C:/fixture/artifact.md';
      artifact.innerHTML = '<span class="artifact-info"><strong>artifact.md</strong></span>';
      document.querySelector('#chat').append(artifact);
    }""")

    page.locator('#projectBrowserNewTab').click()
    expect(page.locator('#projectBrowserHome')).to_be_visible()
    expect(page.locator('#projectBrowserNav')).to_be_hidden()
    expect(page.locator('.workspace-tab[data-kind="home"]')).to_have_count(1)
    expect(page.locator('.project-home-artifact')).to_be_visible()
    readability = page.evaluate("""() => {
      const action = getComputedStyle(document.querySelector('#projectHomeFile'));
      const artifact = getComputedStyle(document.querySelector('.project-home-artifact'));
      const primary = getComputedStyle(document.querySelector('#projectBrowserPanel')).color;
      return {actionSize:parseFloat(action.fontSize), artifactSize:parseFloat(artifact.fontSize),
        actionColor:action.color, artifactColor:artifact.color, primary};
    }""")
    assert readability['actionSize'] >= 15, readability
    assert readability['artifactSize'] >= 14, readability
    assert readability['actionColor'] == readability['primary'], readability
    assert readability['artifactColor'] == readability['primary'], readability
    assert_tab_centers(page)
    assert page.evaluate("""() => {
      const active = document.querySelector('.workspace-tab[data-kind="home"]').getBoundingClientRect();
      const list = document.querySelector('#projectBrowserTabs').getBoundingClientRect();
      return active.left >= list.left - 1 && active.right <= list.right + 1;
    }""")
    page.screenshot(path=str(preview / f'project-new-tab-{width}x{height}.png'), animations='disabled')
    page.locator('#projectBrowserNewTab').click()
    expect(page.locator('.workspace-tab[data-kind="home"]')).to_have_count(2)
    page.locator('.workspace-tab[data-kind="home"]').first.click(button='middle')
    expect(page.locator('.workspace-tab[data-kind="home"]')).to_have_count(1)
    page.locator('#projectHomeBrowser').click()
    page.locator('#projectHomeBrowserUrl').fill('https://example.com/')
    page.locator('#projectHomeBrowserForm button[type="submit"]').click()
    expect(page.locator('.workspace-tab[data-kind="browser"]')).to_have_count(1)
    expect(page.locator('.workspace-tab[data-kind="home"]')).to_have_count(0)
    assert_tab_centers(page)
    expect(page.locator('#projectBrowserNav')).to_be_visible()
    expect(page.locator('#projectBrowserTools')).to_be_hidden()
    expect(page.locator('#projectBrowserUrl')).to_have_attribute('aria-label', 'Browser URL')
    assert page.evaluate("projectCommands.some(row => row.action === 'open' && row.payload.kind === 'browser' && row.payload.newTab)")
    page.screenshot(path=str(preview / f'project-browser-tab-{width}x{height}.png'), animations='disabled')
    page.locator('.workspace-tab[data-kind="browser"]').click(button='middle')
    expect(page.locator('.workspace-tab[data-kind="browser"]')).to_have_count(0)

    page.locator('#projectBrowserNewTab').click()
    expect(page.locator('#projectBrowserHome')).to_be_visible()
    page.locator('#projectHomeProject').click()
    expect(page.locator('#projectLauncher')).to_be_visible()
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    expect(page.locator('#projectBrowserHome')).to_be_visible()
    page.locator('#projectLauncherUrl').press('Escape')
    expect(page.locator('#projectLauncher')).to_be_hidden()
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    expect(page.locator('#projectBrowserHome')).to_be_visible()
    page.locator('#projectHomeProject').click()
    expect(page.locator('#projectLauncher')).to_be_visible()
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    page.screenshot(path=str(preview / f'project-choice-overlay-{width}x{height}.png'), animations='disabled')
    page.locator('#projectLauncherUrl').fill('http://127.0.0.1:5174/')
    page.locator('#projectLauncherNav button[type="submit"]').click()
    expect(page.locator('#projectLauncher')).to_be_hidden()
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    expect(page.locator('#projectBrowserHome')).to_be_hidden()
    expect(page.locator('.workspace-tab[data-kind="project"]')).to_have_count(2)
    assert page.evaluate("projectCommands.some(row => row.action === 'open' && row.payload.kind === 'project' && row.payload.newTab && row.payload.url === 'http://127.0.0.1:5174/')")
    page.locator('.workspace-tab[data-kind="project"]').last.click(button='middle')
    expect(page.locator('.workspace-tab[data-kind="project"]')).to_have_count(1)
    page.locator('.workspace-tab[data-kind="project"][data-id="1"]').locator('.workspace-tab-label').click()
    expect(page.locator('#projectBrowserTools')).to_be_visible()
    toolbar_alignment = page.evaluate("""() => {
      const nav = document.querySelector('#projectBrowserNav').getBoundingClientRect();
      const tools = document.querySelector('#projectBrowserTools').getBoundingClientRect();
      return {delta:Math.abs(nav.top - tools.top), scrollWidth:document.querySelector('#projectBrowserToolbar').scrollWidth};
    }""")
    assert toolbar_alignment['delta'] <= 1, toolbar_alignment
    page.screenshot(path=str(preview / f'project-toolbar-{width}x{height}.png'), animations='disabled')
    page.locator('#projectBrowserViewport').click()
    viewport_menu = page.locator('.action-menu[role="menu"]')
    expect(viewport_menu).to_be_visible()
    expect(viewport_menu.locator('[role="menuitem"]')).to_have_count(4)
    expect(page.locator('#projectBrowserViewport')).to_have_attribute('aria-expanded', 'true')
    viewport_menu.locator('[data-viewport="390x844"]').click()
    expect(page.locator('#projectBrowserViewport')).to_have_attribute('aria-expanded', 'false')
    expect(page.locator('#projectBrowserViewportLabel')).to_have_text('390 × 844')
    page.locator('#projectBrowserViewport').click()
    page.keyboard.press('Escape')
    expect(page.locator('.action-menu[role="menu"]')).to_have_count(0)
    expect(page.locator('#projectBrowserViewport')).to_have_attribute('aria-expanded', 'false')
    expect(page.locator('#projectBrowserViewport')).to_be_focused()
    assert page.evaluate("projectCommands.some(row => row.action === 'viewport' && row.payload.viewport.width === 390 && row.payload.viewport.height === 844)")
    fullscreen_button = page.locator('#projectBrowserFullscreen')
    fullscreen_icon = page.locator('#projectBrowserFullscreenIcon')
    enter_icon = fullscreen_icon.get_attribute('d')
    expect(fullscreen_button).to_have_attribute('aria-label', 'Fullscreen')
    expect(fullscreen_button).to_have_attribute('aria-pressed', 'false')
    if width == 390:
        fullscreen_button.screenshot(path=str(preview / 'project-fullscreen-enter-390.png'), animations='disabled')
    fullscreen_button.click()
    assert page.locator('#projectBrowserPanel').evaluate("node => node.classList.contains('is-fullscreen')")
    expect(fullscreen_button).to_have_attribute('aria-label', 'Exit fullscreen')
    expect(fullscreen_button).to_have_attribute('aria-pressed', 'true')
    exit_icon = fullscreen_icon.get_attribute('d')
    assert exit_icon != enter_icon
    if width == 390:
        fullscreen_button.screenshot(path=str(preview / 'project-fullscreen-exit-390.png'), animations='disabled')
    fullscreen_button.click()
    expect(fullscreen_button).to_have_attribute('aria-label', 'Fullscreen')
    expect(fullscreen_button).to_have_attribute('aria-pressed', 'false')
    assert fullscreen_icon.get_attribute('d') == enter_icon
    assert not page.locator('#projectBrowserPanel').evaluate("node => node.classList.contains('is-fullscreen')")

    page.locator('#projectBrowserAnnotateElement').click()
    assert page.evaluate("projectCommands.some(row => row.action === 'annotation-mode' && row.payload.enabled && row.payload.type === 'element')")
    page.keyboard.press('Escape')
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    assert page.evaluate("projectCommands.some(row => row.action === 'annotation-mode' && row.payload.enabled === false)")
    page.keyboard.press('Escape')
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    page.locator('#projectBrowserAnnotateElement').click()
    page.evaluate("""() => window.receiveProjectSelection({
      sessionId:'shared-fixture', pageId:1,
      selection:{type:'element',url:'http://localhost:3000/',rect:{x:20,y:400,width:350,height:48},
        viewport:{width:390,height:844,dpr:1,scrollX:0,scrollY:0},
        locator:{testId:'increment',role:'button',name:'Increment',cssPath:'#increment',text:'Increment',tag:'button'},
        style:{before:{fontSize:'16px',color:'rgb(0, 0, 0)',whiteSpace:'nowrap'},after:{}}}
    })""")
    expect(page.locator('#projectAnnotationEditor')).to_be_visible()
    page.locator('#projectAnnotationComment').fill('Fix the mobile button overflow')
    page.locator('#projectAnnotationFontSize').fill('14px')
    page.locator('#projectAnnotationWhiteSpace').select_option('normal')
    page.locator('#projectAnnotationEditor button[type="submit"]').click()
    expect(page.locator('#projectAnnotationEditor')).to_be_hidden()
    expect(page.locator('.project-annotation-row')).to_have_count(1)
    expect(page.locator('.project-annotation-row strong')).to_have_text('Fix the mobile button overflow')
    expect(page.locator('#projectBrowserNewTab')).to_be_in_viewport()
    page.locator('#projectBrowserNewTab').click(trial=True)
    created = page.evaluate("projectCommands.find(row => row.action === 'annotation-create').payload")
    assert created['style']['after'] == {'fontSize': '14px', 'whiteSpace': 'normal'}, created

    page.locator('#projectAnnotationsSend').click()
    assert 'User browser annotations: fix the mobile button overflow' in page.locator('#input').input_value()
    expect(page.locator('.attachment-ref-chip').first).to_be_visible()
    assert page.evaluate("projectCommands.some(row => row.action === 'annotations-send' && row.payload.annotationIds.includes('annotation-ui-1'))")
    if page.locator('#projectAnnotationTray').get_attribute('open') is not None:
        page.locator('#projectAnnotationTray > summary').click()
    bounds = page.locator('#projectBrowserPanel').bounding_box()
    assert bounds['width'] <= width and bounds['height'] <= height, (width, height, bounds)
    close_tab(page.locator('.workspace-tab[data-kind="project"]'))
    expect(page.locator('#projectBrowserPanel')).to_be_hidden()
    assert page.evaluate("projectState.visible === false")
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    assert errors == [], errors
    page.close()


def check_last_local_tabs(browser):
    page = browser.new_page(viewport={'width': 1200, 'height': 800}, reduced_motion='reduce')
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex&conversation=shared-fixture',
              wait_until='networkidle')
    page.wait_for_function('uiReady && !loadingSession')
    page.evaluate("projectState.tabs = []; projectState.activePageId = null")
    page.evaluate("window.CamelliaProjectPreview.openFile('C:/fixture/last.md')")
    expect(page.locator('#fileViewer')).to_be_visible()
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(1)
    close_tab(page.locator('.workspace-tab[data-kind="file"]'))
    expect(page.locator('#projectBrowserPanel')).to_be_hidden()
    page.evaluate("window.CamelliaProjectPreview.openNewTab()")
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    expect(page.locator('.workspace-tab[data-kind="home"]')).to_have_count(1)
    close_tab(page.locator('.workspace-tab[data-kind="home"]'))
    expect(page.locator('#projectBrowserPanel')).to_be_hidden()
    page.evaluate("window.CamelliaProjectPreview.openNewTab()")
    page.locator('#projectHomeBrowser').click()
    page.locator('#projectHomeBrowserUrl').fill('https://example.com/')
    page.locator('#projectHomeBrowserForm button[type="submit"]').click()
    expect(page.locator('.workspace-tab[data-kind="browser"]')).to_have_count(1)
    close_tab(page.locator('.workspace-tab[data-kind="browser"]'))
    expect(page.locator('#projectBrowserPanel')).to_be_hidden()
    assert errors == [], errors
    page.close()


def check_windows_tab_strip(browser):
    # Windows keeps its caption when the preview (not the entire app) expands.
    page = browser.new_page(viewport={'width': 1600, 'height': 900}, reduced_motion='reduce')
    page.add_init_script(bridge + """
      window.camelliaWindowChrome = {
        getState: async () => ({enabled:true, height:40, zoomFactor:1.2,
          theme:'light', label:'Application menu', menus:[]}),
        onState() {}, onFocus() {},
      };
    """)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex&conversation=shared-fixture',
              wait_until='networkidle')
    page.wait_for_function('uiReady && !loadingSession && document.querySelector(".desktop-titlebar")')
    for index in range(4):
        page.evaluate("i => CamelliaProjectPreview.openFile('C:/fixture/example-report-' + i + '.txt')", index)

    def check_strip():
        page.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
        result = page.evaluate("""() => {
          const rect = selector => document.querySelector(selector).getBoundingClientRect();
          const caption = rect('.desktop-titlebar'), row = rect('.project-browser-tabs');
          const active = rect('.workspace-tab.is-active'), list = rect('#projectBrowserTabs');
          const blocked = ['.workspace-tab.is-active .workspace-tab-label', '#projectBrowserNewTab',
            '#projectBrowserFullscreen', '#projectBrowserClose'].filter(selector => {
              const r = rect(selector);
              return !document.querySelector(selector).contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            });
          return {overlap:caption.bottom - row.top, left:active.left - list.left, right:list.right - active.right,
            overrun:rect('#fileViewer').bottom - rect('#projectBrowserStage').bottom, blocked};
        }""")
        assert result['overlap'] <= .5 and not result['blocked'], result
        assert min(result['left'], result['right']) >= -1, result
        assert abs(result['overrun']) <= 1, result

    page.set_viewport_size({'width': 800, 'height': 567})
    page.locator('#projectBrowserFullscreen').click()
    check_strip()
    page.locator('#projectBrowserFullscreen').click()
    page.locator('#fileViewerResize').press('Home')
    check_strip()
    page.set_viewport_size({'width': 801, 'height': 600})
    check_strip()
    page.evaluate("() => { projectCommands.length = 0; return CamelliaProjectPreview.selectProjectTab(1); }")
    page.wait_for_function("projectCommands.some(c => c.action === 'bounds' && c.payload.bounds)")
    page.close()


with sync_playwright() as p:
    browser = p.chromium.launch()
    try:
        check_windows_tab_strip(browser)
        for width, height in [(1440, 900), (844, 390), (390, 844)]:
            check(browser, width, height)
        check_last_local_tabs(browser)
    finally:
        browser.close()

print('PASS: project preview, annotation composer and 3 viewport layouts')
