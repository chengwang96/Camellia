"""A stopped goal stays out of the composer; its status lives under the reply."""
import ast
import json
import re
import unicodedata
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
preview = repo / 'dist/ui-preview'
preview.mkdir(parents=True, exist_ok=True)
source = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
fixture = next(ast.literal_eval(node.value) for node in source.body
               if isinstance(node, ast.Assign)
               and any(isinstance(target, ast.Name) and target.id == 'fixture' for target in node.targets))
bridge_node = next(node for node in source.body
                   if isinstance(node, ast.Assign)
                   and any(isinstance(target, ast.Name) and target.id == 'bridge' for target in node.targets))
bridge = ast.literal_eval(bridge_node.value.func.value).replace('FIXTURE', json.dumps(fixture))

long_reason = ('Execution failed 3 times in a row. The provider rejected the request before any output.\n'
               'Check the account quota and retry. ' + 'Detailed context follows. ' * 40)


def normalized(value):
    return unicodedata.normalize('NFC', str(value or '')).replace('\r\n', '\n').strip()

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    scenarios = [
        ('verify', {'phase': 'blocked', 'armed': False,
                    'verification': {'claimId': 'claim-1', 'status': 'rejected', 'attempt': 3, 'assistantSeq': 2,
                                     'reason': 'Shared files can still be deleted.',
                                     'detail': 'Shared files can still be deleted.\n- Test 148 still fails.\n- ' + 'x' * 400}},
         'Shared files can still be deleted.', 'verification-failed'),
        ('inconclusive', {'phase': 'blocked', 'armed': False,
                          'verification': {'claimId': 'claim-2', 'status': 'inconclusive', 'attempt': 3, 'assistantSeq': 2,
                                           'reason': 'The output token limit was reached.',
                                           'detail': 'The output token limit was reached.\n' + 'y' * 400}},
         'The output token limit was reached.', 'verification-inconclusive'),
    ]
    for width, height in [(360, 800), (1200, 850)]:
        for theme in ['light', 'dark']:
            page = browser.new_page(viewport={'width': width, 'height': height}, color_scheme=theme)
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.add_init_script(bridge)
            page.goto((repo / 'src/renderer/chat/workbench.html').as_uri()
                      + '?harness=codex&conversation=shared-fixture', wait_until='networkidle')
            page.wait_for_function('uiReady && !loadingSession')
            page.context.grant_permissions(['clipboard-read', 'clipboard-write'])
            for name, patch, reason, code in scenarios:
                page.evaluate('''patch => {
                   currentGoal = {id:'goal-blocked-' + patch.code, sessionId:context.sessionId,
                     objective:'Verify the completed work', phase:'active', armed:true,
                     elapsedMs:125000, roundsStarted:3, ...patch};
                   const lastTurn = document.querySelector('.turn:last-of-type');
                   if (lastTurn) lastTurn.dataset.seq = '2';
                   deliverGoal({sessionId:context.sessionId, goal:currentGoal});
                }''', {'code': code or 'storage', **patch})
                chip = page.locator('#goalToggle')
                expect(chip).to_contain_text('Goal')
                expect(chip).to_have_class(re.compile('has-verification'))
                assert page.locator('#goalChipRow .goal-chip').count() == 0
                assert page.locator('#goalChipRow .goal-blocked-detail').count() == 0
                status = page.locator('.goal-verification-status')
                expect(status).to_be_visible()
                expect(status.locator('.goal-verification-label')).to_contain_text(
                    'Independent check did not pass' if name == 'verify' else 'Verification did not finish')
                assert normalized(status.get_attribute('title') or '') in normalized(patch['verification']['detail']), (
                    name, repr(reason), repr(status.get_attribute('title')))
                assert status.evaluate('(node) => node.scrollWidth <= node.clientWidth')
                chip.click()
                menu = page.locator('.dsh-pop')
                expect(menu).to_contain_text('Retry verification only')
                if name == 'verify':
                    expect(menu).to_contain_text('Continue fixing')
                assert menu.evaluate('(node) => node.scrollWidth <= node.clientWidth')
                page.keyboard.press('Escape')
                page.locator('.goal-verification-open').click()
                expect(menu).to_contain_text('Retry verification only')
                page.keyboard.press('Escape')
                page.locator('#input').fill('我们为什么受阻，需要解决吗？')
                cardHeight = page.locator('#inputCard').bounding_box()['height']
                page.locator('#goalChipRow').evaluate('(node) => { node.hidden = true; }')
                emptyHeight = page.locator('#inputCard').bounding_box()['height']
                assert cardHeight - emptyHeight < 60, (name, cardHeight, emptyHeight)
                page.locator('#goalChipRow').evaluate('(node) => { node.hidden = false; }')
                page.screenshot(path=str(preview / f'goal-blocked-{name}-{width}-{theme}.png'),
                                animations='disabled')
            assert not errors, errors
            page.close()
    browser.close()

print('PASS: stopped goals keep the composer usable; status stays under the reply with retry')
