"""Goal blocked reasons stay complete, copyable and readable at narrow widths."""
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
        ('storage', {'phase': 'blocked', 'armed': False,
                     'storageError': 'Could not save goal state: disk full'},
         'Could not save goal state: disk full', None),
        ('engine', {'phase': 'blocked', 'armed': False,
                    'blockedReason': {'code': 'repeated-errors', 'message': long_reason}},
         long_reason, 'repeated-errors'),
        ('verify', {'phase': 'blocked', 'armed': False,
                    'blockedReason': {'code': 'verification-failed',
                                      'message': 'The verifier could not find the required test evidence. ' + 'x' * 400}},
         'The verifier could not find the required test evidence.', 'verification-failed'),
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
                  deliverGoal({sessionId:context.sessionId, goal:currentGoal});
                }''', {'code': code or 'storage', **patch})
                chip = page.locator('#goalChipRow .goal-chip').first
                expect(chip).to_contain_text('Goal blocked')
                assert re.search('Why blocked|为什么受阻', chip.get_attribute('title')) is not None
                detail = page.locator('#goalChipRow .goal-blocked-detail')
                expect(detail).to_be_visible()
                if code:
                    expect(detail.locator('.goal-blocked-code')).to_have_text(code)
                else:
                    expect(detail.locator('.goal-blocked-code')).to_have_count(0)
                shown = detail.inner_text()
                printable = detail.locator('.goal-blocked-reason').inner_text() if detail.locator('.goal-blocked-reason').count() else shown
                expected = normalized(reason).split('\n')
                assert all(normalized(line) in normalized(printable) for line in expected if line.strip()), (
                    name, repr(normalized(printable)[:200]), repr(normalized(reason)[:120]))
                assert detail.evaluate('(node) => node.scrollWidth <= node.clientWidth')
                detail.locator('.goal-blocked-copy').click()
                if code:
                    assert code in page.evaluate('navigator.clipboard.readText()')

                chip.click()
                menu = page.locator('.dsh-pop')
                if code:
                    expect(menu.locator('[data-goal-blocked="code"]')).to_contain_text(code)
                else:
                    expect(menu.locator('[data-goal-blocked="code"]')).to_have_count(0)
                assert menu.locator('[data-goal-blocked="reason"]').evaluate(
                    '(node) => node.scrollWidth <= node.clientWidth && node.scrollHeight > 0')
                assert menu.evaluate('(node) => node.scrollWidth <= node.clientWidth')
                page.screenshot(path=str(preview / f'goal-blocked-{name}-{width}-{theme}.png'),
                                animations='disabled')
                page.keyboard.press('Escape')
            assert not errors, errors
            page.close()
    browser.close()

print('PASS: blocked reasons show codes, full text, copy and narrow layouts')
