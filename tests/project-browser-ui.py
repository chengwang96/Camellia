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
      port:4173,pid:42,processName:'node.exe',status:200,relation:'conversation',
      reason:'Linked from this conversation',score:200}],scanning:false,lastRunAt:0,error:''}};
  window.projectPublicState = () => ({ok:true,state:JSON.parse(JSON.stringify(window.projectState))});
  window.dshDesktop.projectBrowserCommand = async (action, payload) => {
    window.projectCommands.push({action,payload});
    const state = window.projectState;
    if (action === 'state' || action === 'discover') return window.projectPublicState();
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
    expect(page.locator('#projectLauncherList .project-discovery-item')).to_have_count(1)
    page.locator('#projectLauncherList .project-discovery-item').click()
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
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(1)
    workspace_bounds = page.locator('#projectBrowserPanel').bounding_box()
    assert abs(workspace_bounds['height'] - height) <= 1, workspace_bounds
    assert abs(workspace_bounds['y']) <= 1, workspace_bounds
    expect(page.locator('#fileViewerClose')).to_be_hidden()
    page.locator('.workspace-tab.is-active .workspace-tab-close').click()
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
    page.locator('.workspace-tab[data-kind="file"]').first.locator('.workspace-tab-close').click()
    expect(page.locator('.workspace-tab[data-kind="file"]')).to_have_count(1)
    page.locator('.workspace-tab[data-kind="file"]').first.locator('.workspace-tab-label').click()
    expect(page.locator('#fileViewerClose')).to_be_hidden()
    page.locator('.workspace-tab.is-active .workspace-tab-close').click()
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
    page.locator('#projectBrowserViewport').select_option('390x844')
    assert page.evaluate("projectCommands.some(row => row.action === 'viewport' && row.payload.viewport.width === 390 && row.payload.viewport.height === 844)")
    page.locator('#projectBrowserFullscreen').click()
    assert page.locator('#projectBrowserPanel').evaluate("node => node.classList.contains('is-fullscreen')")
    page.locator('#projectBrowserFullscreen').click()

    page.locator('#projectBrowserAnnotateElement').click()
    assert page.evaluate("projectCommands.some(row => row.action === 'annotation-mode' && row.payload.enabled && row.payload.type === 'element')")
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
    page.locator('.workspace-tab[data-kind="project"] .workspace-tab-close').click()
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
    page.locator('.workspace-tab[data-kind="file"] .workspace-tab-close').click()
    expect(page.locator('#projectBrowserPanel')).to_be_hidden()
    page.evaluate("window.CamelliaProjectPreview.openNewTab()")
    expect(page.locator('#projectBrowserPanel')).to_be_visible()
    expect(page.locator('.workspace-tab[data-kind="home"]')).to_have_count(1)
    page.locator('.workspace-tab[data-kind="home"] .workspace-tab-close').click()
    expect(page.locator('#projectBrowserPanel')).to_be_hidden()
    page.evaluate("window.CamelliaProjectPreview.openNewTab()")
    page.locator('#projectHomeBrowser').click()
    page.locator('#projectHomeBrowserUrl').fill('https://example.com/')
    page.locator('#projectHomeBrowserForm button[type="submit"]').click()
    expect(page.locator('.workspace-tab[data-kind="browser"]')).to_have_count(1)
    page.locator('.workspace-tab[data-kind="browser"] .workspace-tab-close').click()
    expect(page.locator('#projectBrowserPanel')).to_be_hidden()
    assert errors == [], errors
    page.close()


with sync_playwright() as p:
    browser = p.chromium.launch()
    try:
        for width, height in [(1440, 900), (844, 390), (390, 844)]:
            check(browser, width, height)
        check_last_local_tabs(browser)
    finally:
        browser.close()

print('PASS: project preview, annotation composer and 3 viewport layouts')
