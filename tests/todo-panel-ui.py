"""Task plans stay with the latest reply across consecutive turns. No model calls."""
import ast
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
fixture_source = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
scope = {'__file__': str(repo / 'tests/shared-chat-ui.py')}
for statement in fixture_source.body:
    if isinstance(statement, ast.With):
        break
    exec(compile(ast.Module(body=[statement], type_ignores=[]), '<fixture>', 'exec'), scope)
bridge = scope['bridge'].replace('onConversationEvent:()=>{}', 'onConversationEvent:fn=>{window.deliverEvent=fn;}')

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 1100, 'height': 800})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=kimi', wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('[data-sid="shared-fixture"]').click()
    expect(page.locator('#chat')).to_contain_text('Experiment review')
    page.evaluate("""() => {
      window.sendEvent = event => deliverEvent({session_id:'shared-fixture',engine:'kimi',...event});
      window.startRun = (runId, prompt) => sendEvent({type:'conversation:started',runId,prompt,userSeq:runId});
      window.plan = (runId, entries) => sendEvent({type:'gui:plan',runId,entries});
      window.finishRun = (runId, result) => sendEvent({type:'result',runId,subtype:'success',result});
      startRun(91, 'First request');
      plan(91, [{content:'Old task',status:'in_progress'}]);
    }""")
    panel = page.locator('#chat .todo-panel')
    expect(panel).to_have_count(1)
    expect(panel).to_contain_text('Old task')
    panel.locator('.todo-head').click()
    expect(panel).to_have_class('todo-panel open')
    page.evaluate("""() => {
      window.originalTodoPanel = document.querySelector('#chat .todo-panel');
      finishRun(91, 'First response');
      startRun(92, 'Second request');
      window.latestTurn = document.querySelector('#chat .turn:last-of-type');
      plan(92, [{content:'New active task',status:'in_progress'}, {content:'New pending task',status:'pending'}]);
    }""")
    expect(panel).to_contain_text('New active task')
    expect(panel).to_contain_text('New pending task')
    expect(panel).not_to_contain_text('Old task')
    expect(panel.locator('.todo-counts')).to_have_text('　1 In progress · 1 Pending')
    position = page.evaluate("""() => ({
      preserved: document.querySelector('#chat .todo-panel') === originalTodoPanel,
      expanded: document.querySelector('#chat .todo-panel').classList.contains('open'),
      last: chat.lastElementChild === document.querySelector('#chat .todo-panel'),
      afterLatestTurn: document.querySelector('#chat .todo-panel').previousElementSibling === latestTurn,
    })""")
    assert position == {'preserved': True, 'expanded': True, 'last': True, 'afterLatestTurn': True}, position
    page.evaluate("""() => {
      plan(92, [{content:'New active task',status:'completed'}, {content:'New pending task',status:'in_progress'}]);
      finishRun(92, 'Second response');
    }""")
    expect(panel).to_contain_text('1 In progress · 1 Completed')
    assert page.evaluate("chat.lastElementChild === document.querySelector('#chat .todo-panel')")
    assert not errors, errors
    page.close()
    browser.close()
print('Todo panel: consecutive runs, latest-turn placement, node identity and expanded state passed.')
