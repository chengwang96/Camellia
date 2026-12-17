"""An inline card that changes height must not steal the reader's position."""
import ast
import json
from pathlib import Path
from playwright.sync_api import sync_playwright

repo = Path(__file__).resolve().parents[1]
tree = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
scope = {'__file__': str(repo / 'tests/shared-chat-ui.py')}
for statement in tree.body:
    if isinstance(statement, ast.With):
        break
    exec(compile(ast.Module(body=[statement], type_ignores=[]), '<fixture>', 'exec'), scope)

fixture = dict(scope['fixture'])
fixture['messages'] = [
    {'role': 'user', 'seq': 1, 'text': 'Show the card'},
    {'role': 'assistant', 'engine': 'codex', 'seq': 2, 'text': 'Here is the card.'},
    {'role': 'user', 'seq': 3, 'text': 'Read the details carefully before acting.'},
    {'role': 'assistant', 'engine': 'codex', 'seq': 4, 'text': 'I can inspect it.'},
] + [
    {'role': 'user' if index % 2 else 'assistant', 'seq': index + 5,
     'text': f'History {index}\n\n' + 'A stored paragraph.\n\n' * 5}
    for index in range(24)
]
bridge = scope['bridge'].replace(json.dumps(scope['fixture']), json.dumps(fixture))


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 1100, 'height': 760})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri()
              + '?harness=codex&conversation=shared-fixture', wait_until='networkidle')
    page.wait_for_function('uiReady && !loadingSession')
    page.evaluate("window.chatScroll.scrollTop = 900")
    page.wait_for_timeout(100)
    before = page.evaluate('chatScroll.scrollTop')
    page.evaluate("""() => {
      window.document.querySelector('#chat').insertAdjacentHTML('beforeend',
        '<section class="visualize-block" style="height:420px"></section>');
    }""")
    page.evaluate("""() => new Promise(resolve => {
      const card = document.querySelector('.visualize-block');
      card.style.height = '900px';
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    })""")
    after = page.evaluate('chatScroll.scrollTop')
    assert after == before, (before, after)
    assert page.evaluate('followRunOutput')
    assert not errors, errors
    browser.close()
print('PASS: card height changes preserve a history reading position')
