"""Real Electron/Worker Threads Office preview and editing without Word automation."""
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from docx import Document

repo_root = Path(__file__).resolve().parents[1]


def port():
    with socket.socket() as connection:
        connection.bind(('127.0.0.1', 0))
        return connection.getsockname()[1]


if sys.platform == 'win32':
    executable = repo_root / 'node_modules/electron/dist/electron.exe'
elif sys.platform == 'darwin':
    executable = repo_root / 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
else:
    executable = repo_root / 'node_modules/electron/dist/electron'

with tempfile.TemporaryDirectory(prefix='camellia-office-electron-', ignore_cleanup_errors=True) as temporary:
    root = Path(temporary)
    app = root / 'app'
    home = root / 'home'
    app.mkdir()
    home.mkdir()
    (app / 'desktop-config.json').write_text(json.dumps({
        'port': 0, 'autoRefreshBalances': False, 'language': 'en', 'mode': 'home',
    }), encoding='utf-8')
    document = root / 'Worker preview.docx'
    source = Document()
    source.add_paragraph('First')
    source.add_paragraph('Second')
    source.save(document)
    with zipfile.ZipFile(document) as archive:
        parts = {name: archive.read(name) for name in archive.namelist()}
    parts['word/document.xml'] = parts['word/document.xml'].decode('utf-8').replace(
        '<w:p><w:r><w:t>First</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>First</w:t></w:r><w:commentRangeStart w:id="0"/>'
        '<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>'
    ).encode('utf-8')
    relationships = parts['word/_rels/document.xml.rels'].decode('utf-8').replace('</Relationships>',
        '<Relationship Id="rIdComments" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>')
    parts['word/_rels/document.xml.rels'] = relationships.encode('utf-8')
    parts['word/comments.xml'] = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:comment w:id="0" w:author="Reviewer" w:date="2026-12-16T00:00:00Z">'
        '<w:p><w:r><w:t>Please verify this sentence.</w:t></w:r></w:p></w:comment></w:comments>').encode('utf-8')
    parts['[Content_Types].xml'] = parts['[Content_Types].xml'].decode('utf-8').replace('</Types>',
        '<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>').encode('utf-8')
    with zipfile.ZipFile(document, 'w') as archive:
        for name, data in parts.items():
            archive.writestr(name, data)

    debug, control = port(), port()
    environment = {**os.environ, 'DISCUSSION_UI_TEST_ROOT': str(root),
                   'DISCUSSION_UI_NAVIGATION': '1', 'DISCUSSION_UI_CONTROL_PORT': str(control),
                   'DSH_HOME': str(root / 'dsh'), 'HOME': str(home),
                   'USERPROFILE': os.environ.get('USERPROFILE', str(home)),
                   'KIMI_CODE_HOME': str(home / '.kimi-code')}
    environment.pop('ELECTRON_RUN_AS_NODE', None)
    environment['CAMELLIA_PYTHON'] = sys.executable
    errors = []
    with (root / 'electron.log').open('w', encoding='utf-8') as log:
        process = subprocess.Popen([str(executable), str(repo_root / 'tests/discussion-ui-driver.cjs'),
                                    f'--remote-debugging-port={debug}'], cwd=repo_root, env=environment,
                                   stdout=log, stderr=log,
                                   creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == 'win32' else 0)
        try:
            deadline = time.monotonic() + 45
            while time.monotonic() < deadline:
                assert process.poll() is None, (root / 'electron.log').read_text(encoding='utf-8')
                try:
                    urllib.request.urlopen(f'http://127.0.0.1:{debug}/json/version', timeout=.5)
                    break
                except OSError:
                    time.sleep(.15)
            else:
                raise AssertionError('Electron debugging endpoint did not start')
            with sync_playwright() as playwright:
                browser = playwright.chromium.connect_over_cdp(f'http://127.0.0.1:{debug}')
                context = browser.contexts[0]
                page = context.pages[0] if context.pages else context.wait_for_event('page', timeout=30000)
                page.on('pageerror', lambda error: errors.append(error.stack or str(error)))
                page.set_viewport_size({'width': 1280, 'height': 900})
                page.goto((repo_root / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex', wait_until='networkidle')
                page.wait_for_function('uiReady')
                page.evaluate('path => openFilePreview(path)', str(document))
                preview = page.locator('body > .app > #projectBrowserPanel #fileViewer')
                frame = preview.locator('iframe.file-preview-office-document')
                expect(frame).to_be_visible(timeout=30000)
                pdf_src = frame.get_attribute('src')
                assert pdf_src and pdf_src.startswith('camellia-preview:'), 'Word PDF snapshot should be the default'
                expect(preview.locator('.file-preview-meta-summary')).to_contain_text('Read-only snapshot')
                comments = preview.locator('.file-preview-comments-toggle')
                expect(comments).to_have_text('Show comments (1)')
                # Count exports while opening a second preview of the same
                # revision. The cache must serve it without another Word run.
                export_dirs = set(Path(tempfile.gettempdir()).glob('camellia-docx-pdf-*'))
                page.evaluate('path => openFilePreview(path)', str(document))
                expect(preview.locator('.file-preview-loading')).to_have_count(0, timeout=30000)
                expect(frame).to_be_visible(timeout=30000)
                export_dirs_after = set(Path(tempfile.gettempdir()).glob('camellia-docx-pdf-*'))
                assert export_dirs_after == export_dirs, 'cached PDF should not start a second Word export'
                comments.click()
                expect(comments).to_have_text('Hide comments')
                expect(preview.locator('.file-preview-notice').first).to_contain_text('Comments use the local renderer')
                comments.click()
                expect(comments).to_have_text('Show comments (1)')
                preview.get_by_role('button', name='Edit', exact=True).click()
                blocks = preview.locator('.file-preview-word-block textarea')
                expect(blocks).to_have_count(2)
                first = blocks.nth(0)
                second = blocks.nth(1)
                expect(second).to_have_value('Second')
                expect(first).to_have_attribute('readonly', '')
                expect(first).to_have_attribute('title', 'This paragraph contains a comment and is read-only.')
                second.fill('Edited by worker')
                preview.get_by_role('button', name='Save', exact=True).click()
                expect(preview.locator('.file-preview-editor-status')).to_have_text('Saved', timeout=30000)
                preview.locator('.file-preview-editor-actions').get_by_role('button', name='Preview', exact=True).click()
                expect(frame).to_be_visible(timeout=30000)
                refreshed_src = frame.get_attribute('src')
                assert refreshed_src and refreshed_src.startswith('camellia-preview:'), 'edited preview should use the refreshed Word PDF'
                assert refreshed_src != pdf_src, 'edited preview must not reuse the pre-save Word PDF'
                with zipfile.ZipFile(document) as archive:
                    saved = archive.read('word/document.xml').decode('utf-8')
                assert 'Edited by worker' in saved
                assert not errors, errors
                urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{control}/quit', method='POST'), timeout=3)
                assert process.wait(timeout=15) == 0
                browser.close()
        finally:
            if process.poll() is None:
                try:
                    urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{control}/quit', method='POST'), timeout=3)
                    process.wait(timeout=15)
                except (OSError, subprocess.TimeoutExpired):
                    process.kill()
                    process.wait(timeout=5)
            log.flush()
            log.flush()
            if process.returncode not in (0, None):
                print((root / 'electron.log').read_text(encoding='utf-8'), file=sys.stderr)
                for path in (app / 'logs').glob('*'):
                    if path.is_file():
                        print(path.name, file=sys.stderr)
                        print(path.read_text(encoding='utf-8', errors='replace')[-6000:], file=sys.stderr)

print('PASS: real Electron Office worker preview and editing')
