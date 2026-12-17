"""Text selection actions and agent-reply quote pills in the real renderer."""
import ast
import json
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


repo = Path(__file__).resolve().parents[1]
preview = repo / 'dist/ui-preview'
preview.mkdir(parents=True, exist_ok=True)
module = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
fixture = next(ast.literal_eval(node.value) for node in module.body
               if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == 'fixture'
                                                        for target in node.targets))
first = '第一句是需要引用的完整回复，包含足够多的文字来检查胶囊截断。'
second = 'Second agent reply: keep every line in the quoted prompt.'
fixture['messages'] = [
    {'role': 'user', 'seq': 1, 'text': 'User text must not open the agent quote menu.'},
    {'role': 'assistant', 'seq': 2, 'engine': 'claude', 'text': first},
    {'role': 'user', 'seq': 3, 'text': 'Compare the two answers.'},
    {'role': 'assistant', 'seq': 4, 'engine': 'claude', 'text': second},
]
node = next(node for node in module.body if isinstance(node, ast.Assign)
            and any(isinstance(target, ast.Name) and target.id == 'bridge' for target in node.targets))
bridge = ast.literal_eval(node.value.func.value).replace('FIXTURE', json.dumps(fixture))
bridge = bridge.replace('onConversationEvent:()=>{}', 'onConversationEvent:fn=>{window.deliverEvent=fn;}')
bridge = bridge.replace(
    'conversationCommand:async ({action,payload}) => {',
    'conversationCommand:async ({action,payload}) => {'
    'if(action==="send"){(window.sentPayloads??=[]).push(payload);return {ok:true,runId:901,userSeq:5};}')


def select_reply(page, seq):
    body = page.locator(f'.turn[data-seq="{seq}"] .turn-body')
    body.scroll_into_view_if_needed()
    page.wait_for_timeout(120)
    body.select_text()
    expect(page.locator('.text-quote-menu')).to_be_visible()
    return body.inner_text().strip()


def add_reply(page, seq):
    text = select_reply(page, seq)
    page.locator('[data-quote-action="add"]').click()
    expect(page.locator('.text-quote-menu')).to_be_hidden()
    return text


def mouse_select_reply(page, seq):
    body = page.locator(f'.turn[data-seq="{seq}"] .turn-body')
    body.scroll_into_view_if_needed()
    page.wait_for_timeout(120)
    points = body.evaluate("""body => {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.textContent.trim().length < 8) continue;
        const start = document.createRange();
        start.setStart(node, 0); start.setEnd(node, 1);
        const end = document.createRange();
        end.setStart(node, node.textContent.length - 1); end.setEnd(node, node.textContent.length);
        const a = start.getBoundingClientRect(), b = end.getBoundingClientRect();
        return {x1:a.left + 1, y1:a.top + a.height / 2, x2:b.right - 1, y2:b.top + b.height / 2};
      }
      return null;
    }""")
    assert points is not None
    page.mouse.move(points['x1'], points['y1'])
    page.mouse.down()
    page.mouse.move(points['x2'], points['y2'], steps=14)
    page.mouse.up()
    expect(page.locator('.text-quote-menu')).to_be_visible()
    assert page.evaluate('window.getSelection().toString().trim()') == body.inner_text().strip()
    return body.inner_text().strip()


def quoted(text):
    return '\n'.join('> ' + line for line in text.splitlines())


def finish_send(page):
    page.evaluate("""() => {
      deliverEvent({type:'assistant',session_id:context.sessionId,engine:'claude',runId:901,
        message:{content:[{type:'text',text:'Reply accepted'}]}});
      deliverEvent({type:'result',subtype:'success',session_id:context.sessionId,engine:'claude',runId:901,
        result:'Reply accepted',userSeq:5,assistantSeq:6});
    }""")
    page.wait_for_function('!running && !sending')


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(viewport={'width': 1280, 'height': 860}, reduced_motion='reduce')
    context.grant_permissions(['clipboard-read', 'clipboard-write'])
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error) + '\n' + str(getattr(error, 'stack', ''))))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=claude', wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('[data-sid="shared-fixture"]').click()
    expect(page.locator('.turn[data-seq="2"]')).to_contain_text(first)

    page.locator('.msg-user[data-seq="1"] .bubble').select_text()
    expect(page.locator('.text-quote-menu')).to_have_count(1)
    expect(page.locator('.text-quote-menu')).to_be_hidden()

    copied = mouse_select_reply(page, 2)
    expect(page.locator('.text-quote-action')).to_have_count(2)
    expect(page.locator('[data-quote-action="copy"]')).to_have_text('Copy')
    expect(page.locator('[data-quote-action="add"]')).to_have_text('Add to conversation')
    page.screenshot(path=preview / 'text-quote-selection.png', animations='disabled')
    page.locator('[data-quote-action="copy"]').click()
    expect(page.locator('#statusLine')).to_contain_text('Selection copied')
    assert page.evaluate('navigator.clipboard.readText()') == copied

    add_reply(page, 2)
    expect(page.locator('.text-quote-chip')).to_have_count(1)
    expect(page.locator('#quoteRow')).to_be_visible()
    expect(page.locator('#send')).to_be_enabled()
    expect(page.locator('#input')).to_be_focused()
    label = page.locator('.text-quote-chip-label')
    assert label.evaluate('node => node.scrollWidth > node.clientWidth')
    page.locator('.text-quote-chip').hover()
    expect(page.locator('#textQuotePreview')).to_be_visible()
    expect(page.locator('#textQuotePreview')).to_have_text(first)
    assert label.get_attribute('aria-describedby') == 'textQuotePreview'
    page.locator('.text-quote-chip-remove').click()
    expect(page.locator('#quoteRow')).to_be_hidden()
    expect(page.locator('#send')).to_be_disabled()

    add_reply(page, 2)
    add_reply(page, 4)
    expect(page.locator('.text-quote-chip')).to_have_count(2)
    page.locator('#input').fill('Please compare these replies.')
    page.evaluate('saveDraft()')
    assert page.evaluate("JSON.parse(localStorage.getItem('camellia-chat-draft:shared-fixture')).quotes.length") == 2
    page.locator('[data-sid="another-session"]').click()
    expect(page.locator('#input')).to_have_value('')
    expect(page.locator('#quoteRow')).to_be_hidden()
    page.locator('[data-sid="shared-fixture"]').click()
    expect(page.locator('#input')).to_have_value('Please compare these replies.')
    expect(page.locator('.text-quote-chip')).to_have_count(2)
    page.reload(wait_until='networkidle')
    page.wait_for_function('uiReady && context.sessionId === "shared-fixture"')
    expect(page.locator('#input')).to_have_value('Please compare these replies.')
    expect(page.locator('.text-quote-chip')).to_have_count(2)
    page.locator('#inputCard').screenshot(path=preview / 'text-quote-composer.png', animations='disabled')

    page.locator('#send').click()
    page.wait_for_function('sentPayloads?.length === 1 && !sending')
    payload = page.evaluate('sentPayloads[0]')
    expected_quotes = quoted(first) + '\n\n' + quoted(second)
    assert payload['prompt'] == expected_quotes + '\n\nPlease compare these replies.', payload
    assert payload['displayText'] == expected_quotes + '\n\nPlease compare these replies.', payload
    expect(page.locator('#quoteRow')).to_be_hidden()
    expect(page.locator('.msg-user').last).to_contain_text('Please compare these replies.')
    expect(page.locator('.msg-user').last.locator('.md-quote')).to_have_count(2)
    finish_send(page)

    page.evaluate('setRunning(true)')
    add_reply(page, 2)
    page.locator('#input').fill('Queued request')
    page.locator('#input').press('Alt+Enter')
    page.wait_for_function('messageQueue.length === 1')
    queued = page.evaluate('messageQueue[0]')
    assert queued['text'] == quoted(first) + '\n\nQueued request'
    assert queued['composerText'] == 'Queued request'
    assert queued['quotes'][0]['text'] == first
    expect(page.locator('#quoteRow')).to_be_hidden()
    page.locator('.queue-edit').click()
    expect(page.locator('#input')).to_have_value('Queued request')
    expect(page.locator('.text-quote-chip')).to_have_count(1)
    assert page.evaluate('messageQueue.length') == 0
    page.evaluate('setRunning(false)')

    page.locator('#input').fill('')
    page.locator('#send').click()
    page.wait_for_function('sentPayloads.length === 2 && !sending')
    quote_only = page.evaluate('sentPayloads[1]')
    assert quote_only['prompt'] == quoted(first) + '\n\nPlease respond to the quoted agent reply.'
    assert quote_only['displayText'] == quoted(first)
    finish_send(page)

    page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
    select_reply(page, 2)
    expect(page.locator('[data-quote-action="copy"]')).to_have_text('复制')
    expect(page.locator('[data-quote-action="add"]')).to_have_text('添加到对话')
    page.locator('[data-quote-action="add"]').click()
    add_reply(page, 4)
    page.set_viewport_size({'width': 390, 'height': 844})
    expect(page.locator('.text-quote-chip')).to_have_count(2)
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    chips = page.locator('.text-quote-chip').evaluate_all('nodes => nodes.map(node => {const r=node.getBoundingClientRect();return {left:r.left,right:r.right};})')
    assert all(chip['left'] >= 0 and chip['right'] <= 390 for chip in chips), chips
    page.locator('.text-quote-chip').first.hover()
    preview_box = page.locator('#textQuotePreview').bounding_box()
    assert preview_box['x'] >= 0 and preview_box['x'] + preview_box['width'] <= 390
    page.locator('#inputCard').screenshot(path=preview / 'text-quote-mobile.png', animations='disabled')

    assert not errors, errors
    context.close()
    browser.close()

print('PASS: text selection copy, quote pills, draft restoration, queue editing and quoted sends')
