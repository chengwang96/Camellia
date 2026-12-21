from pathlib import Path

from playwright.sync_api import expect, sync_playwright


root = Path(__file__).resolve().parents[3]
artifacts = root / 'artifacts' / 'project-preview-demo'
artifacts.mkdir(parents=True, exist_ok=True)
sample = artifacts / 'sample-note.txt'
sample.write_text('Camellia upload verification\nThis file is safe to upload.\n', encoding='utf-8')

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 1440, 'height': 1000}, reduced_motion='reduce')
    errors = []
    external = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('request', lambda request: external.append(request.url) if not request.url.startswith('http://127.0.0.1:4173') else None)
    try:
        page.goto('http://127.0.0.1:4173', wait_until='networkidle')
        page.evaluate("fetch('/api/reset', {method:'POST'})")
        page.reload(wait_until='networkidle')
        expect(page.locator('h1')).to_contain_text('指出问题')
        expect(page.locator('#countValue')).to_have_text('0')
        page.screenshot(path=str(artifacts / 'desktop.png'), full_page=True)

        page.locator('#incrementButton').click()
        expect(page.locator('#countValue')).to_have_text('1')
        page.reload(wait_until='networkidle')
        expect(page.locator('#countValue')).to_have_text('1')

        page.locator('#noteInput').fill('shared-state-test')
        page.locator('#saveNoteButton').click()
        expect(page.locator('#noteValue')).to_have_text('shared-state-test')
        assert page.evaluate("fetch('/api/state').then(response => response.json()).then(state => state.note)") == 'shared-state-test'

        page.locator('#passwordInput').fill('demo-only-password')
        page.locator('#uploadInput').set_input_files(str(sample))
        expect(page.locator('#uploadName')).to_have_text('sample-note.txt')
        page.locator('#uploadButton').click()
        expect(page.locator('#uploadResult')).to_be_visible()
        expect(page.locator('#uploadSummary')).to_contain_text('sample-note.txt')
        expect(page.locator('#uploadPreview')).to_contain_text('Camellia upload verification')
        expect(page.locator('#stateLog li')).to_have_count(4)
        expect(page.locator('#stateLog')).to_contain_text('Counter incremented')
        expect(page.locator('#stateLog')).to_contain_text('Note saved')
        expect(page.locator('#stateLog')).to_contain_text('File uploaded')

        page.locator('#contrastButton').click()
        expect(page.locator('#contrastButton')).to_have_text('恢复配色')

        page.set_viewport_size({'width': 390, 'height': 844})
        button = page.locator('#overflowButton').bounding_box()
        ticket = page.locator('.ticket').bounding_box()
        assert button['x'] + button['width'] > ticket['x'] + ticket['width'], (button, ticket)
        page.screenshot(path=str(artifacts / 'mobile-390.png'), full_page=True)
        page.set_viewport_size({'width': 844, 'height': 390})
        page.screenshot(path=str(artifacts / 'landscape-844.png'), full_page=True)

        page.locator('#resetButton').click()
        expect(page.locator('#countValue')).to_have_text('0')
        expect(page.locator('#noteValue')).to_have_text('（空）')
        expect(page.locator('#uploadResult')).to_be_hidden()
        expect(page.locator('#noteInput')).to_have_value('')
        expect(page.locator('#passwordInput')).to_have_value('')
        assert errors == [], errors
        assert external == [], external
    finally:
        browser.close()

print('PASS: counter, persisted state, note, privacy field, upload, chart, reset and 3 viewport screenshots')
