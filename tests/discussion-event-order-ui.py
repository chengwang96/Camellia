"""Verify terminal-answer and snapshot ordering through real Electron event delivery."""
import json
import os
import socket
import subprocess
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]


def port():
    with socket.socket() as connection:
        connection.bind(('127.0.0.1', 0))
        return connection.getsockname()[1]


def emit(control, payload):
    request = urllib.request.Request(f'http://127.0.0.1:{control}/event', method='POST',
                                     data=json.dumps(payload).encode('utf8'), headers={'content-type': 'application/json'})
    return urllib.request.urlopen(request, timeout=5).read()


temporary = (repo / '.tmp/discussion-event-order-last').resolve()
if temporary.exists():
    import shutil
    shutil.rmtree(temporary, ignore_errors=True)
temporary.mkdir(parents=True)
root = temporary
(root / 'app').mkdir()
(root / 'home').mkdir()
(root / 'app/desktop-config.json').write_text(json.dumps({'port': 0, 'autoRefreshBalances': False, 'language': 'en'}), encoding='utf8')
debug, control = port(), port()
environment = {**os.environ, 'DISCUSSION_UI_TEST_ROOT': str(root), 'DISCUSSION_UI_NAVIGATION': '1', 'DISCUSSION_UI_EVENT_ORDER': '1',
               'DISCUSSION_UI_CONTROL_PORT': str(control), 'DSH_HOME': str(root / 'dsh'),
               'HOME': str(root / 'home'), 'USERPROFILE': str(root / 'home'),
               'KIMI_CODE_HOME': str(root / 'home/.kimi-code')}
environment.pop('ELECTRON_RUN_AS_NODE', None)
errors = []
seed = r"""
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DiscussionManager } = require('./src/engines/discussions/manager');
const root = process.env.DISCUSSION_UI_TEST_ROOT;
const manager = new DiscussionManager({ dir: path.join(root, 'app/discussions') });
const group = manager.create({ title: 'Event order', cwd: path.join(root, 'work') });
const member = manager.addMember(group.id, { name: 'Reviewer', engine: 'codex', connection: 'subscription',
  model: 'fixture-model', accountRef: 'fixture-account', contextWindow: 32000 });
const request = manager.enqueue(group.id, { requestId: 'event-order', text: 'Question', participantIds: [member.id] });
const delivery = manager.prepare(group.id, request.deliveryIds[0]);
manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'Synthetic input', inputThroughSeq: delivery.inputThroughSeq });
manager.start(group.id, delivery.id, delivery.generation, randomUUID());
manager.complete(group.id, delivery.id, delivery.generation, 'Final answer', { ...delivery, deliveryId: delivery.id, stopped: true, released: true });
manager.store.close();
process.stdout.write(JSON.stringify(group.id));
"""
group_id = json.loads(subprocess.run(['node', '-e', seed], cwd=repo, env=environment, check=True, capture_output=True, text=True).stdout)
with open(root / 'electron.log', 'w', encoding='utf8') as output:
    process = subprocess.Popen([str(repo / 'node_modules/electron/dist/electron.exe'),
                                str(repo / 'tests/discussion-ui-driver.cjs'), f'--remote-debugging-port={debug}'],
                               cwd=repo, env=environment, stdout=output, stderr=output,
                               creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        deadline = time.monotonic() + 50
        while True:
            if process.poll() is not None or time.monotonic() >= deadline:
                raise AssertionError((root / 'electron.log').read_text(encoding='utf8'))
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{debug}/json/version', timeout=.5)
                break
            except OSError:
                time.sleep(.15)
        with sync_playwright() as p:
            browser = p.chromium.connect_over_cdp(f'http://127.0.0.1:{debug}')
            context = browser.contexts[0]
            page = context.pages[0] if context.pages else context.wait_for_event('page', timeout=30000)
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.set_viewport_size({'width': 1280, 'height': 900})
            expect(page.locator('#openDiscussions')).to_be_visible(timeout=30000)
            page.locator('#openDiscussions').click()
            expect(page.locator('#groupTitle')).to_have_text('Event order')

            # Use one committed completion, then exercise renderer ordering.
            sent = page.evaluate("window.dshDesktop.discussion('load', { id: %r })" % group_id)
            assert sent['ok']
            delivery = sent['group']['deliveries'][0]
            seq = sent['group'].get('eventSeq', 0)

            emit(control, {'discussionId': group_id, 'type': 'answer', 'deliveryId': delivery['id'],
                            'text': 'STALE PARTIAL', 'eventSeq': seq + 1})
            expect(page.locator('#messages')).not_to_contain_text('STALE PARTIAL')

            emit(control, {'discussionId': group_id, 'type': 'answer', 'deliveryId': delivery['id'],
                            'text': 'LATE PARTIAL', 'eventSeq': seq + 2})
            page.wait_for_timeout(150)
            expect(page.locator('#messages')).not_to_contain_text('LATE PARTIAL')
            expect(page.locator('#messages')).not_to_contain_text('STALE PARTIAL')
            stale = dict(sent['group'])
            stale['eventSeq'] = max(0, seq - 1)
            stale['deliveries'] = [{**delivery, 'status': 'completed', 'partialText': ''}]
            (root / 'stale-load.json').write_text(json.dumps(stale), encoding='utf8')
            emit(control, {'discussionId': group_id, 'type': 'phase', 'eventSeq': seq + 3, 'summary': None})
            page.wait_for_timeout(150)
            expect(page.locator('#messages')).to_contain_text('Final answer')
            expect(page.locator('#messages')).not_to_contain_text('LATE PARTIAL')
            assert not (root / 'stale-load.json').exists(), 'The stale snapshot was not exercised by a real load'
            assert not errors, errors
            browser.close()
    finally:
        try:
            urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{control}/quit', method='POST'), timeout=3)
            process.wait(timeout=15)
        except Exception:
            process.kill()
            process.wait(timeout=5)
print('PASS: real Electron event delivery keeps terminal attempts free of late text deltas. Synthetic service only.')
