"""Connection failover and timeout state stay visible inside the live turn."""
import ast
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
fixture_tree = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
fixture = next(ast.literal_eval(node.value) for node in fixture_tree.body
               if isinstance(node, ast.Assign)
               and any(isinstance(target, ast.Name) and target.id == 'fixture' for target in node.targets))
bridge_node = next(node for node in fixture_tree.body if isinstance(node, ast.Assign)
                   and any(isinstance(target, ast.Name) and target.id == 'bridge' for target in node.targets))
bridge = ast.literal_eval(bridge_node.value.func.value).replace('FIXTURE', json.dumps(fixture))
bridge += r"""(() => {
  const command = window.dshDesktop.conversationCommand;
  window.dshDesktop.watchConversation = async () => ({ok:true});
  window.dshDesktop.onConversationEvent = fn => { window.deliver = fn; return () => {}; };
  window.dshDesktop.conversationCommand = async request => {
    if (request.action !== 'load-session') return command(request);
    const result = await command(request);
    if (request.payload !== 'shared-fixture') return result;
    result.activity = 'running';
    result.live = {sessionId:'shared-fixture',engine:'codex',runId:7,startedAt:Date.now()-120000,
      prompt:'Wait for a route',displayText:'Wait for a route',userSeq:3,attachments:[],
      messages:result.messages,events:[{type:'gui:api-route',state:'waiting',provider:'restored',
        session_id:'shared-fixture',runId:7,eventSeq:1}],eventSeq:1};
    return result;
  };
})();"""

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 1440, 'height': 900})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex', wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('[data-sid="shared-fixture"]').click()
    expect(page.locator('.run-status')).to_be_visible()
    expect(page.locator('.run-status .run-text')).to_have_text('Waiting for a response from restored…')

    page.evaluate("""deliver({type:'gui:api-route',state:'waiting',provider:'slow',
      session_id:'shared-fixture',runId:7,eventSeq:2})""")
    expect(page.locator('.run-status .run-text')).to_have_text('Waiting for a response from slow…')

    page.evaluate("""deliver({type:'gui:api-route',state:'waiting',provider:'fast',
      failure:{provider:'slow',reason:'Connection failed or timed out'},attempt:2,elapsedMs:125000,
      session_id:'shared-fixture',runId:7,eventSeq:3})""")
    expect(page.locator('.run-status .run-text')).to_have_text(
        'slow · Connection failed or timed out · Trying another route through fast… · Attempt 2 · Waited 125s')

    page.evaluate("""deliver({type:'gui:api-route',state:'exhausted',
      failure:{provider:'fast',reason:'Connection failed or timed out'},attempt:3,elapsedMs:245000,
      session_id:'shared-fixture',runId:7,eventSeq:4})""")
    expect(page.locator('.run-status .run-text')).to_have_text(
        'fast · Connection failed or timed out · No available API route. Waiting for the engine to handle the error… · Attempt 3 · Waited 245s')

    page.evaluate("""deliver({type:'gui:api-route',state:'clear',
      session_id:'shared-fixture',runId:7,eventSeq:5})""")
    expect(page.locator('.run-status .run-text')).to_have_text('Working…')

    page.evaluate("""deliver({type:'result',subtype:'stopped',is_error:false,result:'',
      session_id:'shared-fixture',engine:'codex',runId:7,userSeq:3,eventSeq:6,
      apiRouteFailure:{provider:'fast',reason:'Connection failed or timed out'}})""")
    expect(page.locator('.run-result')).to_contain_text(
        'Stopped · fast · Connection failed or timed out')
    expect(page.locator('.run-status')).to_have_count(0)
    assert not errors, errors
    browser.close()
