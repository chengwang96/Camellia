"""Failed sends reuse a committed user message and keep an uncommitted draft editable."""
import ast
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


repo = Path(__file__).resolve().parents[1]
fixture_source = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
scope = {'__file__': str(repo / 'tests/shared-chat-ui.py')}
for statement in fixture_source.body:
    if isinstance(statement, ast.With):
        break
    exec(compile(ast.Module(body=[statement], type_ignores=[]), '<fixture>', 'exec'), scope)
bridge = scope['bridge'].replace('window.fixturePreferences =',
    'fixture.messages[0].seq=1; fixture.messages[0].at=Date.now(); window.fixturePreferences =')

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    page = browser.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=claude', wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('[data-sid="shared-fixture"]').click()
    expect(page.locator('.msg-user')).to_have_count(1)
    page.evaluate('''() => {
      const user = document.querySelector('.msg-user').messageData;
      showFailedSend({text: user.text, at: user.at, error: 'Engine unavailable'});
    }''')
    expect(page.locator('.msg-user')).to_have_count(1)
    expect(page.locator('.failed-send')).to_contain_text('Engine unavailable')
    expect(page.locator('.msg-user .message-actions .message-edit')).to_be_hidden()
    page.evaluate('''() => {
      document.querySelector('.failed-send span').textContent =
        'Failed to start: ' + 'Compaction summary request limit reached. '.repeat(12);
    }''')
    button = page.locator('.failed-send button')
    expect(button.locator('svg')).to_have_count(1)
    expect(button).to_have_attribute('aria-label', page.evaluate("window.CamelliaI18n.t('Edit message')"))
    dimensions = button.evaluate('''element => ({
      width: element.getBoundingClientRect().width,
      height: element.getBoundingClientRect().height,
      scrollWidth: element.scrollWidth,
      scrollHeight: element.scrollHeight
    })''')
    assert dimensions['width'] >= dimensions['scrollWidth'], dimensions
    assert dimensions['height'] < 40, dimensions
    page.locator('.failed-send button').click()
    expect(page.locator('.message-editor')).to_be_visible()
    expect(page.locator('.msg-user')).to_have_count(1)
    page.locator('.message-editor button', has_text='Cancel').click()

    page.evaluate("showFailedSend({text:'New attempt',at:Date.now(),error:'Connection failed'})")
    expect(page.locator('.msg-user')).to_have_count(2)
    page.locator('.failed-send button').click()
    expect(page.locator('#input')).to_have_value('New attempt')
    expect(page.locator('.msg-user')).to_have_count(1)

    page.fill('#input', '')
    page.evaluate('''() => {
      applyVisualizeAction({type: 'submit', label: 'Approve', title: 'Plan', payload: {ok: true}});
    }''')
    expect(page.locator('#cardActionDraft')).to_be_visible()
    assert 'Approve' in page.locator('#input').input_value()
    page.locator('#cardActionDraft .card-action-draft-remove').click()
    expect(page.locator('#input')).to_have_value('')

    page.evaluate('''() => {
      showFailedSend({
        text: 'Camellia card action (structured user choice):\\n{"cardId":"card-1"}',
        displayText: 'Card decision · Approve',
        at: Date.now(),
        error: 'Connection failed'
      });
    }''')
    expect(page.locator('.msg-user')).to_have_count(2)
    page.locator('.failed-send button').click()
    expect(page.locator('#input')).to_have_value('Card decision · Approve')
    assert page.evaluate("cardActionDraft?.text.startsWith('Camellia card action')")
    page.evaluate('clearCardActionDraft({clearComposer: true})')
    expect(page.locator('#input')).to_have_value('')

    page.evaluate('''() => {
      const message = {
        text: 'Camellia card action (structured user choice):\\n{"cardId":"card-2"}',
        displayText: 'Card decision · Merge',
        attachments: []
      };
      messageQueue.push(message);
      editQueuedMessage(message);
    }''')
    expect(page.locator('#input')).to_have_value('Card decision · Merge')
    assert page.evaluate("cardActionDraft?.text.includes('card-2')")
    page.evaluate('clearCardActionDraft({clearComposer: true})')
    expect(page.locator('#input')).to_have_value('')
    assert not errors, errors
    browser.close()

print('Failed send UI checks passed')
