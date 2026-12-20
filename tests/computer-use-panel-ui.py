"""Exercise the computer-use preview, stop and takeover controls without model calls."""
import ast
import base64
import io
import json
from pathlib import Path

from PIL import Image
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
bridge = bridge.replace(
    "if(action==='load-session') return {ok:true,...conversation,preferences:window.fixturePreferences,settings};",
    "if(action==='load-session') {"
    "const finish = () => { window.currentComputerTask = window.restoreComputerUse || null;"
    "return {ok:true,...conversation,computerUse:window.restoreComputerUse || null,"
    "preferences:window.fixturePreferences,settings}; };"
    "if(window.deferLoadSession) { window.deferLoadSession=false; window.loadSessionPending=true;"
    "return new Promise(resolve => { window.resolveLoadSession = () => {"
    "window.loadSessionPending=false; window.resolveLoadSession=null; resolve(finish()); }; }); }"
    "return finish(); }")
bridge += r"""(() => {
  window.computerCommands = [];
  window.computerViewCalls = 0;
  window.computerViewPending = false;
  window.deferComputerView = false;
  window.deferComputerStop = false;
  window.currentComputerTask = null;
  window.computerProfile = {busy:false, loginOpen:false, exists:false, cookies:0, sessionCookies:0, savedAt:0,
    hasLoginState:false};
  window.dshDesktop.onComputerUseProfile = fn => { window.receiveComputerUseProfile = fn; return () => {}; };
  window.pushComputerUseProfile = profile => { if (window.receiveComputerUseProfile) window.receiveComputerUseProfile(profile); };
  window.dshDesktop.computerUseCommand = async (action, payload) => {
    if (action === 'view') {
      window.computerViewCalls += 1;
      if (window.deferComputerView) {
        window.deferComputerView = false;
        window.computerViewPending = true;
        return new Promise(resolve => {
          window.resolveComputerView = task => {
            window.computerViewPending = false;
            window.resolveComputerView = null;
            resolve({ok:true, task});
          };
        });
      }
      return {ok:true, task:window.currentComputerTask};
    }
    if (action === 'history') {
      const at = Date.now();
      return {ok:true, entries:[
        {at, taskId:'computer-fixture', sessionId:'shared-fixture', engine:'codex', kind:'web',
          action:'approval', result:'timed_out'},
        {at:at-1, taskId:'computer-fixture', sessionId:'shared-fixture', engine:'codex', kind:'web',
          action:'approval', result:'denied'},
        {at:at-2000, taskId:'computer-fixture', sessionId:'shared-fixture', engine:'codex', kind:'web',
          action:'start', result:'awaiting_approval'},
        {at:at-10000, taskId:'older-fixture', sessionId:'shared-fixture', engine:'codex', kind:'web',
          action:'click', tool:'click', ok:true},
      ]};
    }
    if (action === 'status') return {ok:true, profile:window.computerProfile};
    if (action === 'login-window-open') {
      computerCommands.push({action, payload});
      window.computerProfile = {...window.computerProfile, busy:true, loginOpen:true, exists:true};
      return {ok:true, open:true, url:payload.url, profile:window.computerProfile};
    }
    if (action === 'profile-clear') {
      computerCommands.push({action, payload});
      window.computerProfile = {...window.computerProfile, busy:false, loginOpen:false, exists:false,
        cookies:0, sessionCookies:0, savedAt:0, hasLoginState:false};
      return {ok:true, profile:window.computerProfile};
    }
    computerCommands.push({action, payload});
    if (action === 'confirm') {
      const next = {...window.currentComputerTask, confirmation:null};
      window.currentComputerTask = next;
      return {ok:true, ...next};
    }
    if (action === 'approve') {
      const next = {...window.awaitingComputerTask, status:'starting', summary:''};
      window.currentComputerTask = next;
      return {ok:true, ...next};
    }
    if (action === 'deny') return {ok:true, task_id:payload.taskId, kind:'web', title:'Check the fixture form',
      goal:'Open the form and verify its labels', status:'denied', summary:'Denied by the user'};
    if (action === 'stop') {
      const next = {ok:true, task_id:payload.taskId, kind:'web', title:'Check the fixture form',
        goal:'Open the form and verify its labels', status:'cancelled', summary:'Stopped by the user'};
      window.currentComputerTask = next;
      if (window.deferComputerStop) {
        window.deferComputerStop = false;
        return new Promise(resolve => {
          window.resolveComputerStop = () => {
            window.resolveComputerStop = null;
            resolve(next);
          };
        });
      }
      return next;
    }
    if (action === 'take-over') {
      const next = {ok:true, task_id:payload.taskId, kind:'web', title:'Check the fixture form',
        goal:'Open the form and verify its labels', status:'cancelled', summary:'Taken over by the user', takenOver:true};
      window.currentComputerTask = next;
      return next;
    }
    return {ok:true, task:null};
  };
  window.deliverComputerUseFor = (sessionId, task, status='started') => {
    window.currentComputerTask = task;
    return window.receiveEvent({type:'conversation:computer-use', session_id:sessionId, status, task});
  };
  window.deliverComputerUse = (task, status='started') =>
    window.deliverComputerUseFor('shared-fixture', task, status);
  window.deliverCurrentComputerUse = (task, status='started') =>
    window.deliverComputerUseFor(window.fixtureConversation?.id || 'shared-fixture', task, status);
  window.useFixtureConversation = id => {
    window.fixtureConversation = {id, title:id, origin:'codex', currentEngine:'codex',
      workspaceId:null, messages:[]};
  };
})();"""
bridge = bridge.replace('onConversationEvent:()=>{}', 'onConversationEvent:fn=>{window.receiveEvent=fn;}')

def preview_image():
    # A tiny 1x1 fixture proved only that an <img> existed. This image has
    # real page chrome and text-sized blocks so the viewer test also proves
    # that the screenshot is rendered at a useful size.
    rows = []
    for y in range(80):
        cells = ''.join('<rect x="%d" y="%d" width="8" height="8" fill="%s"/>'
                        % (x * 12, y * 12, '#e8eefc' if y < 10 else '#ffffff' if (x + y) % 3 else '#2563eb')
                        for x in range(60))
        rows.append(cells)
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="720" height="960" viewBox="0 0 720 960">'
           '<rect width="720" height="960" fill="#f7f9ff"/>' + ''.join(rows) + '</svg>')
    return base64.b64encode(svg.encode()).decode()


task = {
    'task_id': 'computer-fixture',
    'kind': 'web',
    'target': {'kind': 'web', 'url': 'https://example.com/form'},
    'title': 'Check the fixture form',
    'goal': 'Open the form and verify its labels',
    'status': 'running',
    'engine': 'codex',
    'steps': 3,
    'preview': {'mimeType': 'image/svg+xml', 'data': preview_image()},
    'lastObservation': {'kind': 'web', 'url': 'https://example.com/form', 'title': 'Fixture form',
                        'snapshot': 'button [Submit] uid=submit1\ninput [Name] uid=name1'},
}

def active_element(page):
    return page.evaluate("""() => {
      const node = document.activeElement;
      if (!node) return null;
      const style = getComputedStyle(node);
      return {
        tag: node.tagName,
        id: node.id || '',
        cls: typeof node.className === 'string' ? node.className : '',
        text: (node.innerText || node.getAttribute('aria-label') || node.getAttribute('alt') || '').trim().slice(0, 80),
        outline: style.outlineStyle,
        width: style.outlineWidth,
        shadow: style.boxShadow,
        preview: node.classList?.contains('work-computer-use-preview') || false,
        previewOpen: node.classList?.contains('work-computer-use-preview-open') || false,
        stop: node.dataset?.computerUseCommand === 'stop',
        takeover: node.dataset?.computerUseCommand === 'take-over',
        summary: node.tagName === 'SUMMARY',
      };
    }""")

def assert_focus_visible(page, label):
    info = active_element(page)
    assert info and (info['outline'] != 'none' or info['shadow'] != 'none'), (label, info)
    return info

def assert_controls_labelled(page):
    missing = page.evaluate("""() => [...document.querySelectorAll(
        '#workPanel button, #workPanel [role="button"], #computerUseApprovalDialog button, .computer-use-preview-dialog button')]
      .filter(node => {
        const style = getComputedStyle(node);
        return style.display !== 'none' && style.visibility !== 'hidden' && node.getClientRects().length
          && !((node.innerText || '').trim() || node.getAttribute('aria-label') || node.title);
      })
      .map(node => node.outerHTML.slice(0, 160))""")
    assert missing == [], missing

def tab_until(page, predicate, max_tabs=60):
    seen = []
    for _ in range(max_tabs):
        page.keyboard.press('Tab')
        info = active_element(page)
        seen.append(info)
        if predicate(info):
            return info, seen
    raise AssertionError(('tab target not reached', seen))

def check(browser, theme, width, height):
    page = browser.new_page(viewport={'width': width, 'height': height}, color_scheme=theme,
                            reduced_motion='reduce')
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex&conversation=shared-fixture',
              wait_until='networkidle')
    page.wait_for_function('uiReady && !loadingSession')
    page.evaluate('task => window.deliverComputerUse(task)', task)
    expect(page.locator('#workPanel')).to_be_visible()
    expect(page.locator('.work-computer-use')).to_be_visible()
    assert page.evaluate("""() => {
      const card = document.querySelector('.work-computer-use');
      return card.tagName === 'DETAILS' && card.open && card.dataset.workDisclosure === 'computer-use';
    }""")
    page.locator('.work-computer-use > summary').focus()
    page.keyboard.press('Enter')
    expect(page.locator('.work-computer-use h2')).to_be_hidden()
    page.keyboard.press('Enter')
    expect(page.locator('.work-computer-use h2')).to_be_visible()
    expect(page.locator('.work-computer-use h2')).to_have_text('Check the fixture form')
    site = page.locator('.work-computer-use-site')
    expect(site.locator('.work-computer-use-site-label')).to_have_text('Current page')
    expect(site.locator('strong')).to_have_text('Fixture form')
    expect(site.locator('.work-computer-use-site-url')).to_have_text('example.com/form')
    expect(page.locator('.work-computer-use-preview')).to_be_visible()
    expect(page.locator('.work-computer-use-preview-open')).to_have_text('View full preview')
    expect(page.locator('.work-computer-use-observation')).to_contain_text('Submit')
    snapshot = page.locator('.work-computer-use details[data-work-disclosure="computer-use-diagnostics"]')
    expect(snapshot).to_have_count(1)
    assert snapshot.evaluate('(node) => !node.open')
    expect(snapshot.locator('.work-computer-use-observation')).to_be_hidden()
    expect(snapshot.locator('.work-computer-use-observation')).to_contain_text('Submit')
    expect(page.locator('.work-computer-use-login')).to_contain_text('No website login state saved yet')
    expect(page.locator('[data-computer-use-command="take-over"]')).to_have_count(0)
    assert page.locator('#workPanel').get_attribute('aria-label') == 'Work panel'
    status = page.locator('.work-computer-use .work-state')
    assert status.get_attribute('role') == 'status'
    assert status.get_attribute('aria-live') == 'polite'
    preview_image = page.locator('.work-computer-use-preview')
    assert preview_image.get_attribute('role') == 'button'
    assert preview_image.get_attribute('tabindex') == '0'
    assert preview_image.get_attribute('aria-label') == 'View full preview'
    assert preview_image.get_attribute('alt')
    assert_controls_labelled(page)
    work_aria = page.locator('.work-computer-use').aria_snapshot()
    assert 'heading "Check the fixture form"' in work_aria
    assert 'button "View full preview"' in work_aria
    assert 'button "Stop"' in work_aria
    assert 'button "Take over"' not in work_aria
    page.evaluate("""task => window.deliverComputerUse(
      {...task, status:'completed', summary:'Fixture task finished.'}, 'finished')""", task)
    expect(page.locator('.work-computer-use .work-state')).to_have_text('completed')
    expect(page.locator('.work-computer-use-note')).to_have_text('Task completed.')
    completed_footer = page.locator('.work-computer-use-footer')
    expect(completed_footer).to_be_visible()
    expect(completed_footer.locator('[data-computer-use-login="true"]')).to_have_count(0)
    expect(completed_footer.locator('.work-computer-use-actions')).to_have_count(0)
    completed_layout = page.evaluate("""() => {
      const card = document.querySelector('.work-computer-use').getBoundingClientRect();
      const note = document.querySelector('.work-computer-use-note').getBoundingClientRect();
      return {cardLeft: card.left, cardRight: card.right, noteLeft: note.left, noteRight: note.right};
    }""")
    assert abs(completed_layout['noteLeft'] - (completed_layout['cardLeft'] + 12)) <= 2, completed_layout
    assert completed_layout['noteRight'] <= completed_layout['cardRight'] - 11, completed_layout
    page.evaluate("task => window.deliverComputerUse(task)", task)
    expect(page.locator('.work-computer-use .work-state')).to_have_text('Running')

    page.locator('#workPanelToggle').focus()
    reached = {'close': False, 'preview': False, 'previewOpen': False,
               'stop': False, 'summary': False}
    for _ in range(50):
        page.keyboard.press('Tab')
        info = active_element(page)
        if info['id'] == 'workPanelClose':
            reached['close'] = True
            assert_focus_visible(page, 'work panel close')
        if info['preview']:
            reached['preview'] = True
            assert_focus_visible(page, 'preview image')
        if info['previewOpen']:
            reached['previewOpen'] = True
            assert_focus_visible(page, 'preview button')
        if info['stop']:
            reached['stop'] = True
            assert_focus_visible(page, 'stop button')
        if info['takeover']:
            raise AssertionError('web task exposed Take over')
        if info['summary']:
            reached['summary'] = True
    assert all(reached.values()), reached

    page.locator('.work-computer-use-preview-open').focus()
    page.keyboard.press('Enter')
    dialog = page.locator('.computer-use-preview-dialog')
    expect(dialog).to_be_visible()
    assert page.evaluate("""() => {
      const dialog = document.querySelector('.computer-use-preview-dialog');
      return dialog.open && dialog.matches(':modal')
        && dialog.getAttribute('aria-labelledby') === 'computerUsePreviewTitle'
        && getComputedStyle(document.getElementById('computerUsePreviewTitle')).display !== 'none';
    }""")
    preview_aria = dialog.aria_snapshot()
    assert 'dialog "Latest computer-use preview"' in preview_aria
    assert 'button "Close preview"' in preview_aria
    if not page.evaluate("document.activeElement?.classList.contains('computer-use-preview-close')"):
        raise AssertionError(('preview initial focus', active_element(page)))
    assert dialog.locator('.computer-use-preview-close').get_attribute('aria-label') == 'Close preview'
    page.keyboard.press('Tab')
    assert page.evaluate("document.activeElement?.classList.contains('computer-use-preview-close')")
    assert_focus_visible(page, 'preview close')
    full = dialog.locator('.computer-use-preview-full')
    expect(full).to_be_visible()
    box = full.bounding_box()
    assert box['width'] > 300 and box['height'] > 200, (theme, width, height, box)
    assert box['width'] <= width and box['height'] <= height, (box, width, height)
    colors = dialog.locator('.computer-use-preview-stage').screenshot()
    decoded = Image.open(io.BytesIO(colors)).convert('RGB').getcolors(maxcolors=1 << 16)
    assert len(decoded) > 60, (theme, width, height, len(decoded))
    stage = dialog.locator('.computer-use-preview-stage').bounding_box()
    viewport = page.viewport_size
    assert stage['width'] > 200 and stage['height'] > 200, (theme, width, height, stage)
    assert stage['width'] <= viewport['width'] and stage['height'] <= viewport['height'], (stage, viewport)
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    page.screenshot(path=str(preview / f'computer-use-viewer-{theme}-{width}x{height}.png'), animations='disabled')
    dialog.locator('.computer-use-preview-close').click()
    expect(dialog).to_have_count(0)
    assert page.evaluate("document.activeElement?.classList.contains('work-computer-use-preview-open')")
    page.locator('.work-computer-use-preview').focus()
    page.keyboard.press('Enter')
    dialog = page.locator('.computer-use-preview-dialog')
    expect(dialog).to_be_visible()
    page.keyboard.press('Escape')
    expect(dialog).to_have_count(0)
    assert page.evaluate("document.activeElement?.classList.contains('work-computer-use-preview')")
    stop_button = page.locator('[data-computer-use-command="stop"]')
    expect(stop_button).to_be_visible()
    expect(stop_button).to_have_text('Stop')
    assert stop_button.locator('svg, img').count() == 0
    stop_style = stop_button.evaluate("""node => {
      const style = getComputedStyle(node);
      return {before: getComputedStyle(node, '::before').content,
        background: style.backgroundColor, color: style.color};
    }""")
    assert stop_style['before'] in ('none', 'normal'), stop_style
    assert stop_style['background'] != 'rgba(0, 0, 0, 0)', stop_style
    assert stop_style['color'] == 'rgb(255, 255, 255)', stop_style
    expect(page.locator('.work-computer-use details[data-work-disclosure="computer-use-timeline"]')).to_have_count(0)
    page.screenshot(path=str(preview / f'computer-use-{theme}-{width}x{height}.png'), animations='disabled')
    page.locator('[data-computer-use-command="stop"]').focus()
    page.keyboard.press('Enter')
    page.wait_for_function('computerCommands.length === 1')
    expect(page.locator('.work-computer-use-note')).to_be_visible()
    page.evaluate("""task => window.deliverComputerUse({...task, status:'failed',
      error:'Could not close the upstream session: still alive'})""", task)
    expect(page.locator('.work-computer-use [data-computer-use-command="stop"]')).to_be_visible()
    expect(page.locator('.work-computer-use [data-computer-use-command="take-over"]')).to_have_count(0)
    expect(page.locator('.work-computer-use .work-review-error')).to_contain_text('still alive')
    expect(page.locator('#workPanelBadge')).not_to_have_attribute('hidden', '')
    page.locator('[data-computer-use-command="stop"]').focus()
    page.keyboard.press('Enter')
    page.wait_for_function('computerCommands.length === 2')
    assert page.evaluate("computerCommands[1].action === 'stop' && computerCommands[1].payload.taskId === 'computer-fixture'")
    expect(page.locator('.work-computer-use-note')).to_be_visible()
    page.evaluate("""task => window.deliverComputerUse({...task, task_id:'computer-desktop',
      kind:'desktop', title:'Desktop fixture task', status:'running'})""", task)
    expect(page.locator('.work-computer-use h2')).to_have_text('Desktop fixture task')
    expect(page.locator('[data-computer-use-command="take-over"]')).to_be_visible()
    expect(page.locator('[data-computer-use-command="stop"]')).to_be_visible()
    desktop_aria = page.locator('.work-computer-use').aria_snapshot()
    assert 'button "Take over"' in desktop_aria
    assert 'button "Stop"' in desktop_aria
    assert_controls_labelled(page)
    page.locator('[data-computer-use-command="take-over"]').focus()
    page.keyboard.press('Enter')
    page.wait_for_function('computerCommands.length === 3')
    assert page.evaluate("computerCommands[2].action === 'take-over' && computerCommands[2].payload.taskId === 'computer-desktop'")
    expect(page.locator('.work-computer-use-note')).to_be_visible()
    page.locator('#workPanelClose').focus()
    page.keyboard.press('Enter')
    expect(page.locator('#workPanel')).to_be_hidden()
    assert page.evaluate("document.activeElement?.id") == 'workPanelToggle'
    page.evaluate("""task => {
      window.awaitingComputerTask = {...task, status:'awaiting_approval', steps:4,
        timeline:[{at:Date.now(), action:'start', ok:true},
          {at:Date.now(), action:'observe', tool:'take_snapshot', ok:true},
          {at:Date.now(), action:'click', tool:'click', ok:false}]};
      window.deliverComputerUse(window.awaitingComputerTask, 'approval');
    }""", task)
    expect(page.locator('#computerUseApprovalDialog')).to_be_visible()
    expect(page.locator('[data-computer-use-command="approve"]')).to_have_count(0)
    expect(page.locator('[data-computer-use-command="approve-session"]')).to_have_count(0)
    expect(page.locator('[data-computer-use-command="deny"]')).to_have_count(0)
    expect(page.locator('.computer-use-approval-card')).to_have_count(0)
    expect(page.locator('#computerUseApprovalTitle')).to_have_text('Allow background computer use?')
    expect(page.locator('#computerUseApprovalKind')).to_have_text('Web computer use')
    expect(page.locator('#computerUseApprovalTarget')).to_have_text('https://example.com/form')
    expect(page.locator('#computerUseApprovalDetail')).to_have_text('Check the fixture form')
    expect(page.locator('#computerUseApprovalGoal')).to_have_text('Open the form and verify its labels')
    expect(page.locator('#computerUseApprovalOnce')).to_have_text('Allow once')
    expect(page.locator('#computerUseApprovalSession')).to_have_text('Allow for this session')
    expect(page.locator('#computerUseApprovalDeny')).to_have_text('Deny')
    expect(page.locator('#computerUseApprovalNote')).to_contain_text('dedicated browser profile')
    assert page.evaluate("""() => {
      const dialog = document.getElementById('computerUseApprovalDialog');
      const described = (dialog.getAttribute('aria-describedby') || '').split(/\\s+/).filter(Boolean);
      return dialog.open && dialog.matches(':modal')
        && dialog.getAttribute('aria-labelledby') === 'computerUseApprovalTitle'
        && described.length === 4 && described.includes('computerUseApprovalTarget')
        && described.every(id => (document.getElementById(id)?.textContent || '').trim());
    }""")
    approval_aria = page.locator('#computerUseApprovalDialog').aria_snapshot()
    assert 'dialog "Allow background computer use?"' in approval_aria
    for label in ['Deny', 'Allow for this session', 'Allow once']:
        assert ('button "' + label + '"') in approval_aria, (label, approval_aria)
    assert page.evaluate("document.activeElement?.id") == 'computerUseApprovalOnce'
    assert page.locator('#computerUseApprovalStatus').get_attribute('role') == 'alert'
    approval_ids = set()
    for _ in range(6):
        page.keyboard.press('Tab')
        info = assert_focus_visible(page, 'approval tab')
        approval_ids.add(info['id'])
        assert info['id'] in {'computerUseApprovalDeny', 'computerUseApprovalSession',
                              'computerUseApprovalOnce'}, info
    assert approval_ids == {'computerUseApprovalDeny', 'computerUseApprovalSession',
                            'computerUseApprovalOnce'}
    assert page.locator('#computerUseApprovalDialog .question-card').evaluate(
        '(node) => node.scrollWidth <= node.clientWidth')
    expect(page.locator('#workPanel')).to_be_hidden()
    page.screenshot(path=str(preview / f'computer-use-approval-{theme}-{width}x{height}.png'), animations='disabled')
    page.evaluate("window.deliverComputerUse(window.awaitingComputerTask, 'approval')")
    expect(page.locator('#workPanel')).to_be_hidden()
    expect(page.locator('#computerUseApprovalDialog')).to_be_visible()
    assert page.evaluate("""() => ['computerUseApprovalOnce', 'computerUseApprovalSession',
      'computerUseApprovalDeny'].includes(document.activeElement?.id)""")
    page.locator('#computerUseApprovalSession').focus()
    page.keyboard.press('Enter')
    page.wait_for_function('computerCommands.length === 4')
    assert page.evaluate("computerCommands[3].action === 'approve' && computerCommands[3].payload.scope === 'session'")
    expect(page.locator('#computerUseApprovalDialog')).to_be_hidden()
    expect(page.locator('#workPanel')).to_be_hidden()
    view_calls = page.evaluate('window.computerViewCalls')
    page.locator('#workPanelToggle').focus()
    page.keyboard.press('Enter')
    expect(page.locator('#workPanel')).to_be_visible()
    page.wait_for_function(f'window.computerViewCalls > {view_calls}')
    expect(page.locator('[data-computer-use-command="stop"]')).to_be_visible()
    current_step = page.locator('.work-computer-use-current-step')
    expect(current_step).to_be_visible()
    expect(current_step.locator('.work-computer-use-current-label')).to_have_text('Current step')
    expect(current_step.locator('.work-computer-use-current-action')).to_have_text('Click')
    expect(current_step.locator('.work-computer-use-current-state')).to_have_text('Refused')
    page.evaluate("""task => window.deliverComputerUse({...task, status:'cancelled'})""", task)
    expect(page.locator('.work-computer-use-note')).to_be_visible()
    expect(page.locator('.work-computer-use [data-computer-use-login="true"]')).to_be_visible()
    expect(page.locator('.work-computer-use [data-work-disclosure="computer-use-audit"]')).to_have_count(0)
    expect(page.locator('#workPanelBody > details[data-work-disclosure="computer-use-audit"]')).to_be_visible()
    overview_order = page.evaluate("""() => [...document.querySelectorAll('#workPanelBody > details[data-work-disclosure]')]
      .map(node => node.dataset.workDisclosure)""")
    assert overview_order[:2] == ['computer-use', 'computer-use-audit'], overview_order
    page.evaluate("""task => window.deliverComputerUse(
      {...task, task_id:'computer-fixture-escape', status:'awaiting_approval'}, 'approval')""", task)
    expect(page.locator('#computerUseApprovalDialog')).to_be_visible()
    page.keyboard.press('Escape')
    page.wait_for_function('computerCommands.length === 5')
    assert page.evaluate("computerCommands[4].action === 'deny' && computerCommands[4].payload.taskId === 'computer-fixture-escape'")
    expect(page.locator('#computerUseApprovalDialog')).to_be_hidden()
    assert page.evaluate("!document.getElementById('computerUseApprovalDialog')?.contains(document.activeElement)")
    expect(page.locator('.work-computer-use-note')).to_contain_text('not approved')
    page.evaluate("window.deliverComputerUse(null, 'update')")
    audit = page.locator('#workPanelBody > details[data-work-disclosure="computer-use-audit"]')
    expect(audit).to_have_count(1)
    expect(audit).to_be_visible()
    expect(audit.locator(':scope > summary .work-section-count')).to_have_text('3')
    font_sizes = page.evaluate("""() => {
      const audit = document.querySelector('details[data-work-disclosure="computer-use-audit"] > summary');
      const tasks = document.querySelector('details[data-work-disclosure="tasks"] > summary');
      return [
        getComputedStyle(audit).fontSize,
        getComputedStyle(tasks).fontSize,
        getComputedStyle(audit).fontWeight,
        getComputedStyle(tasks).fontWeight
      ];
    }""")
    assert font_sizes[0] == font_sizes[1]
    assert font_sizes[2] == font_sizes[3]
    page.locator('details[data-work-disclosure="computer-use-audit"] > summary').focus()
    page.keyboard.press('Enter')
    expect(audit.locator('.work-computer-use-audit-group')).to_have_count(2)
    expect(audit.locator('.work-computer-use-audit-row')).to_have_count(3)
    first_row = audit.locator('.work-computer-use-audit-row').first
    expect(first_row).to_be_visible()
    expect(first_row.locator('.work-computer-use-timeline-action')).to_have_text('Request background approval')
    expect(first_row.locator('.work-computer-use-timeline-state')).to_have_text('Timed out')
    row_font = audit.locator('.work-computer-use-audit-row').first.evaluate(
        '(node) => getComputedStyle(node).fontSize')
    assert row_font == font_sizes[0], (row_font, font_sizes[0])
    page.screenshot(path=str(preview / f'computer-use-history-{theme}-{width}x{height}.png'), animations='disabled')
    assert audit.evaluate('(node) => node.scrollWidth <= node.clientWidth')
    page.evaluate("""task => {
      window.restoreComputerUse = {...task, task_id:'computer-fixture-restore', status:'awaiting_approval'};
      return openHistorySession('shared-fixture');
    }""", task)
    expect(page.locator('#computerUseApprovalDialog')).to_be_visible()
    expect(page.locator('#computerUseApprovalDetail')).to_have_text('Check the fixture form')
    page.keyboard.press('Escape')
    page.wait_for_function('computerCommands.length === 6')
    assert page.evaluate("computerCommands[5].action === 'deny' && computerCommands[5].payload.taskId === 'computer-fixture-restore'")
    expect(page.locator('#computerUseApprovalDialog')).to_be_hidden()
    page.evaluate("""task => {
      window.awaitingComputerTask = {...task, task_id:'computer-second',
        title:'Second conversation task', status:'awaiting_approval'};
      window.restoreComputerUse = null;
      window.fixtureConversation = {id:'second-conversation', title:'Second conversation',
        origin:'codex', currentEngine:'codex', workspaceId:null, messages:[]};
      return openHistorySession('second-conversation');
    }""", task)
    page.evaluate("window.deliverComputerUseFor('second-conversation', window.awaitingComputerTask, 'approval')")
    expect(page.locator('#computerUseApprovalDialog')).to_be_visible()
    expect(page.locator('#computerUseApprovalDetail')).to_have_text('Second conversation task')
    expect(page.locator('#computerUseApprovalTarget')).to_have_text('https://example.com/form')
    page.locator('#computerUseApprovalOnce').focus()
    page.keyboard.press('Enter')
    page.wait_for_function('computerCommands.length === 7')
    assert page.evaluate("computerCommands[6].action === 'approve' && computerCommands[6].payload.sessionId === 'second-conversation'")
    expect(page.locator('#computerUseApprovalDialog')).to_be_hidden()
    page.evaluate("""task => window.deliverComputerUseFor('second-conversation',
      {...task, task_id:'needs-login', status:'needs_login', summary:'Sign in to this site first'}, 'finished')""", task)
    expect(page.locator('#workPanel')).to_be_visible()
    expect(page.locator('.work-computer-use .work-state')).to_have_text('Needs login')
    expect(page.locator('.work-computer-use-note')).to_contain_text('Sign in to this site in the Camellia login window')
    login_button = page.locator('.work-computer-use [data-computer-use-login="true"]')
    expect(login_button).to_be_visible()
    expect(login_button).to_have_text('Open login window')
    needs_login_layout = page.evaluate("""() => {
      const card = document.querySelector('.work-computer-use').getBoundingClientRect();
      const note = document.querySelector('.work-computer-use-note').getBoundingClientRect();
      const actions = document.querySelector('.work-computer-use-actions').getBoundingClientRect();
      return {cardLeft: card.left, cardRight: card.right, noteLeft: note.left,
        actionsLeft: actions.left, actionsRight: actions.right};
    }""")
    assert abs(needs_login_layout['noteLeft'] - (needs_login_layout['cardLeft'] + 12)) <= 2, needs_login_layout
    assert abs(needs_login_layout['actionsRight'] - (needs_login_layout['cardRight'] - 12)) <= 2, needs_login_layout
    assert needs_login_layout['noteLeft'] < needs_login_layout['actionsLeft'], needs_login_layout
    assert_controls_labelled(page)
    login_button.focus()
    page.keyboard.press('Enter')
    page.wait_for_function('computerCommands.length === 8')
    assert page.evaluate("computerCommands[7].action === 'login-window-open' && computerCommands[7].payload.url === 'https://example.com/form'")
    expect(page.locator('.work-computer-use-login')).to_contain_text('Login window open —')
    expect(page.locator('.work-computer-use [data-computer-use-login="true"]')).to_have_count(0)
    page.evaluate("window.computerProfile = {busy:false, loginOpen:false, exists:true, cookies:1, sessionCookies:1, savedAt:Date.now()}")
    expect(page.locator('.work-computer-use-login')).to_contain_text('Website login state saved', timeout=4000)
    expect(page.locator('.work-computer-use-note')).to_contain_text('Login state saved. Run the task again to reuse it.')
    expect(page.locator('.work-computer-use [data-computer-use-login="true"]')).to_be_visible()
    clear_button = page.locator('.work-computer-use [data-computer-use-login-clear="true"]')
    expect(clear_button).to_be_visible()
    page.screenshot(path=str(preview / f'computer-use-login-{theme}-{width}x{height}.png'), animations='disabled')
    clear_button.focus()
    page.keyboard.press('Enter')
    page.wait_for_function('computerCommands.length === 9')
    assert page.evaluate("computerCommands[8].action === 'profile-clear'")
    expect(page.locator('.work-computer-use-login')).to_contain_text('No website login state saved yet')
    expect(page.locator('.work-computer-use-note')).to_contain_text('Sign in to this site in the Camellia login window')

    page.evaluate("window.pushComputerUseProfile({busy:false, loginOpen:false, exists:true, cookies:6, sessionCookies:1, savedAt:Date.now(), hasLoginState:false})")
    expect(page.locator('.work-computer-use-login')).to_contain_text('No website login state saved yet')
    expect(page.locator('.work-computer-use-note')).to_contain_text('Sign in to this site in the Camellia login window')
    page.evaluate("window.pushComputerUseProfile({busy:false, loginOpen:false, exists:true, cookies:1, sessionCookies:1, savedAt:Date.now()})")
    expect(page.locator('.work-computer-use-login')).to_contain_text('Website login state saved')
    expect(page.locator('.work-computer-use-note')).to_contain_text('Login state saved. Run the task again to reuse it.')
    page.evaluate("window.pushComputerUseProfile({busy:false, loginOpen:false, exists:true, cookies:0, sessionCookies:0, savedAt:0, hasLoginState:false})")
    expect(page.locator('.work-computer-use-login')).to_contain_text('No website login state saved yet')

    page.evaluate("""task => {
      const next = {...task, task_id:'confirm-fixture', status:'running',
        confirmation:{id:'origin-1', kind:'origin', origin:'https://other.test', url:'https://other.test/path'}};
      window.currentComputerTask = next;
      window.deliverComputerUseFor('second-conversation', next, 'confirmation');
    }""", task)
    expect(page.locator('#computerUseApprovalDialog')).to_be_visible()
    expect(page.locator('#computerUseApprovalKind')).to_have_text('Website access')
    expect(page.locator('#computerUseApprovalTitle')).to_have_text('Allow access to this website?')
    expect(page.locator('#computerUseApprovalTarget')).to_have_text('https://other.test/path')
    expect(page.locator('#computerUseApprovalOnce')).to_be_visible()
    expect(page.locator('#computerUseApprovalSession')).to_be_visible()
    expect(page.locator('#computerUseApprovalSession')).to_have_text('Always allow this site in this conversation')
    page.locator('#computerUseApprovalOnce').focus()
    page.keyboard.press('Enter')
    page.wait_for_function('computerCommands.length === 10')
    assert page.evaluate("computerCommands[9].action === 'confirm' && computerCommands[9].payload.confirmationId === 'origin-1' && computerCommands[9].payload.allow === true && computerCommands[9].payload.scope === 'once'")
    expect(page.locator('#computerUseApprovalDialog')).to_be_hidden()

    page.evaluate("""task => {
      const next = {...task, task_id:'confirm-fixture', status:'running',
        confirmation:{id:'origin-2', kind:'origin', origin:'https://other.test', url:'https://other.test/path'}};
      window.currentComputerTask = next;
      window.deliverComputerUseFor('second-conversation', next, 'confirmation');
    }""", task)
    expect(page.locator('#computerUseApprovalDialog')).to_be_visible()
    page.locator('#computerUseApprovalSession').focus()
    page.keyboard.press('Enter')
    page.wait_for_function('computerCommands.length === 11')
    assert page.evaluate("computerCommands[10].action === 'confirm' && computerCommands[10].payload.confirmationId === 'origin-2' && computerCommands[10].payload.allow === true && computerCommands[10].payload.scope === 'session'")
    expect(page.locator('#computerUseApprovalDialog')).to_be_hidden()

    page.evaluate("""task => {
      const next = {...task, task_id:'confirm-fixture', status:'running',
        confirmation:{id:'upload-1', kind:'upload', origin:'https://example.com',
          url:'https://example.com/form', filePaths:Array.from({length:32},
            (_, index) => 'C:\\\\Users\\\\fixture\\\\file-' + String(index + 1).padStart(2, '0') + '.pdf')}};
      window.currentComputerTask = next;
      window.deliverComputerUseFor('second-conversation', next, 'confirmation');
    }""", task)
    expect(page.locator('#computerUseApprovalDialog')).to_be_visible()
    expect(page.locator('#computerUseApprovalKind')).to_have_text('File upload')
    expect(page.locator('#computerUseApprovalTitle')).to_have_text('Allow this file upload?')
    expect(page.locator('#computerUseApprovalTarget')).to_have_text(
        'Upload to: https://example.com/form\n\n'
        + '\n'.join('C:\\Users\\fixture\\file-%02d.pdf' % index for index in range(1, 33)))
    expect(page.locator('#computerUseApprovalGoal')).to_be_hidden()
    expect(page.locator('#computerUseApprovalDetail')).to_contain_text('website will receive these files')
    expect(page.locator('#computerUseApprovalSession')).to_be_hidden()
    page.locator('#computerUseApprovalDeny').focus()
    page.keyboard.press('Enter')
    page.wait_for_function('computerCommands.length === 12')
    assert page.evaluate("computerCommands[11].action === 'confirm' && computerCommands[11].payload.confirmationId === 'upload-1' && computerCommands[11].payload.allow === false")
    expect(page.locator('#computerUseApprovalDialog')).to_be_hidden()

    page.evaluate("""async () => {
      window.useFixtureConversation('race-a');
      window.restoreComputerUse = null;
      window.currentComputerTask = null;
      await openHistorySession('race-a');
    }""")
    page.evaluate("""task => {
      const seeded = {...task, task_id:'race-preview', title:'Preview race task', status:'running',
        updatedAt:100, summary:''};
      window.currentComputerTask = seeded;
      window.deliverCurrentComputerUse(seeded, 'started');
    }""", task)
    expect(page.locator('.work-computer-use h2')).to_have_text('Preview race task')
    page.locator('.work-computer-use-preview-open').click()
    expect(page.locator('.computer-use-preview-dialog')).to_be_visible()
    page.evaluate("""task => window.deliverCurrentComputerUse(
      {...task, task_id:'race-preview', status:'running', updatedAt:110, summary:'Preview refreshed'})""", task)
    expect(page.locator('.computer-use-preview-dialog')).to_be_visible()
    page.locator('.computer-use-preview-close').click()
    expect(page.locator('.computer-use-preview-dialog')).to_have_count(0)
    assert page.evaluate("""() => document.activeElement?.isConnected
      && document.activeElement.classList.contains('work-computer-use-preview-open')""")
    page.locator('.work-computer-use-preview-open').click()
    expect(page.locator('.computer-use-preview-dialog')).to_be_visible()
    page.evaluate("""async () => {
      window.restoreComputerUse = null;
      window.currentComputerTask = null;
      await openHistorySession('race-a');
    }""")
    expect(page.locator('.computer-use-preview-dialog')).to_have_count(0)

    page.evaluate("""task => {
      const oldTask = {...task, task_id:'race-sync', title:'Older sync task', status:'running',
        updatedAt:200, summary:'older summary'};
      window.staleComputerTask = oldTask;
      window.currentComputerTask = oldTask;
      window.deliverCurrentComputerUse(oldTask, 'started');
    }""", task)
    expect(page.locator('.work-computer-use h2')).to_have_text('Older sync task')
    page.locator('#workPanelClose').click()
    expect(page.locator('#workPanel')).to_be_hidden()
    page.evaluate("window.deferComputerView = true")
    page.locator('#workPanelToggle').click()
    page.wait_for_function('window.computerViewPending === true')
    page.evaluate("""task => {
      const newer = {...task, task_id:'race-sync', title:'Newer live task', status:'completed',
        updatedAt:300, summary:'live wins'};
      window.currentComputerTask = newer;
      window.deliverCurrentComputerUse(newer, 'finished');
    }""", task)
    expect(page.locator('.work-computer-use h2')).to_have_text('Newer live task')
    page.evaluate("window.resolveComputerView(window.staleComputerTask)")
    page.wait_for_timeout(60)
    expect(page.locator('.work-computer-use h2')).to_have_text('Newer live task')
    expect(page.locator('.work-computer-use .work-state')).to_have_text('completed')
    expect(page.locator('.work-computer-use-summary')).to_have_text('live wins')

    page.evaluate("""task => {
      const running = {...task, task_id:'race-stop', title:'Stop race task', status:'running',
        updatedAt:400, summary:''};
      window.currentComputerTask = running;
      window.deliverCurrentComputerUse(running, 'started');
    }""", task)
    expect(page.locator('.work-computer-use h2')).to_have_text('Stop race task')
    page.evaluate("window.deferComputerStop = true")
    page.locator('[data-computer-use-command="stop"]').click()
    page.wait_for_function('typeof window.resolveComputerStop === "function"')
    expect(page.locator('[data-computer-use-command="stop"]')).to_be_disabled()
    page.evaluate("""async task => {
      window.useFixtureConversation('race-b');
      const other = {...task, task_id:'race-other', title:'Other conversation task', status:'running',
        updatedAt:500, summary:'Other conversation'};
      window.currentComputerTask = other;
      window.restoreComputerUse = other;
      await openHistorySession('race-b');
    }""", task)
    page.wait_for_function("context.sessionId === 'race-b'")
    expect(page.locator('.work-computer-use h2')).to_have_text('Other conversation task')
    other_stop = page.locator('[data-computer-use-command="stop"]')
    expect(other_stop).to_be_visible()
    expect(other_stop).to_be_enabled()
    page.evaluate("() => window.resolveComputerStop()")
    page.wait_for_timeout(60)
    expect(page.locator('.work-computer-use h2')).to_have_text('Other conversation task')
    expect(page.locator('.work-computer-use .work-state')).to_have_text('Running')
    expect(page.locator('.work-computer-use-summary')).to_have_text('Other conversation')
    expect(other_stop).to_be_enabled()

    page.evaluate("""task => {
      window.useFixtureConversation('race-c');
      window.restoreComputerUse = null;
      window.currentComputerTask = null;
      window.deferLoadSession = true;
      window.pendingOpenSession = openHistorySession('race-c');
      window.liveLoadedTask = {...task, task_id:'race-loaded', title:'Loaded live task', status:'running',
        updatedAt:600, summary:'live during load'};
    }""", task)
    page.wait_for_function('window.loadSessionPending === true')
    page.evaluate("""() => {
      window.deferComputerView = true;
      window.deliverCurrentComputerUse(window.liveLoadedTask, 'update');
      window.resolveLoadSession();
    }""")
    page.wait_for_function('window.computerViewPending === true')
    page.evaluate("() => window.pendingOpenSession")
    expect(page.locator('.work-computer-use h2')).to_have_text('Loaded live task')
    expect(page.locator('.work-computer-use .work-state')).to_have_text('Running')
    expect(page.locator('.work-computer-use-summary')).to_have_text('live during load')
    page.evaluate("window.resolveComputerView(window.liveLoadedTask)")
    page.wait_for_timeout(60)
    expect(page.locator('.work-computer-use h2')).to_have_text('Loaded live task')
    assert not errors, errors
    page.close()


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    for theme, width, height in [('light', 1280, 820), ('dark', 760, 900), ('light', 390, 844)]:
        check(browser, theme, width, height)
    browser.close()
print('PASS: computer-use approval across conversations, preview, keyboard/focus/dialog accessibility, background state, stop, takeover, login window and narrow layout')
