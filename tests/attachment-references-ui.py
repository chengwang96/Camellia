"""Attachment chips stay compact while references remain numbered and previewable."""
import ast
import json
from pathlib import Path

from playwright.sync_api import sync_playwright, expect


repo = Path(__file__).resolve().parents[1]
module = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
fixture = next(ast.literal_eval(node.value) for node in module.body
               if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == 'fixture'
                                                         for target in node.targets))
bridge_node = next(node for node in module.body if isinstance(node, ast.Assign)
                   and any(isinstance(target, ast.Name) and target.id == 'bridge' for target in node.targets))
bridge = ast.literal_eval(bridge_node.value.func.value).replace('FIXTURE', json.dumps(fixture))
bridge += r"""(() => {
  window.opened = [];
      window.dshDesktop.previewFile = async path => {
    opened.push(path);
        if (/\.(mp4|webm|mov|m4v)$/i.test(path)) {
          return {ok:true, file:{name:path.split('/').pop(), path, kind:'video', url:VIDEO_URL, size:100}};
        }
    return {ok:true, file:{name:path.split('/').pop(), path, kind:'image', url:IMAGE_URL, size:100}};
  };
  window.dshDesktop.saveClipboardImage = () => new Promise(resolve => { window.saveImage = resolve; });
  window.dshDesktop.saveClipboardFile = async ({name,type}) => {
    window.pastedFile = {name,type};
    return {ok:true,attachment:{path:'D:/Fixture/'+name,name}};
  };
  const command = window.dshDesktop.conversationCommand;
  window.dshDesktop.conversationCommand = async request => {
    if (request.action === 'send') {
      window.sentPayload = request.payload;
      return {ok:true,sessionId:'shared-fixture',userSeq:3,runId:10};
    }
    return command(request);
  };
})();""".replace('IMAGE_URL', json.dumps((repo / 'assets/icon-256.png').as_uri())).replace(
    'VIDEO_URL', json.dumps('data:video/webm;base64,GkXfo0AgQoaBAUL3gQFC8oEEQvOBCEKChHdlYm1Ch4ECQoWBAhhTgGcBAAAAAAAB'))

output = repo / 'dist/ui-preview'
output.mkdir(parents=True, exist_ok=True)
files = [(repo / 'assets/icon-256.png').as_posix(), 'D:/Fixture/notes.pdf',
         'D:/Fixture/pasted-image-1797430231383-78b1b0b4-6254-49e0-9e65-be804b145246.png',
         'D:/Fixture/clip.mp4']
url = (repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex&conversation=shared-fixture'


def assert_aligned(chip):
    # Compare the actual inline box against the next Chinese/Latin character,
    # including at non-default text sizes. A baseline offset drifts with zoom.
    delta = chip.evaluate("""chip => {
      const r = document.createRange(), text = chip.nextSibling;
      r.setStart(text, 0); r.setEnd(text, 1);
      const a = chip.getBoundingClientRect(), b = r.getBoundingClientRect();
      return a.y + a.height / 2 - b.y - b.height / 2;
    }""")
    assert abs(delta) < 1.6, delta


def assert_chip_flush(bubble):
    # A chip beside text must not reserve extra inline space after the final
    # glyph. This happened when its percentage max-width was resolved against
    # the shrink-to-fit bubble in Chromium.
    metrics = bubble.evaluate("""bubble => {
      const block = bubble.querySelector('.md-paragraph');
      const range = document.createRange();
      range.selectNodeContents(block);
      const lines = [...range.getClientRects()].filter(rect => rect.width);
      const text = lines[lines.length - 1];
      if (!text) return null;
      const bubbleRight = bubble.getBoundingClientRect().right;
      return {
        content: bubbleRight - parseFloat(getComputedStyle(bubble).paddingRight),
        block: block.getBoundingClientRect().right,
        text: text.right,
      };
    }""")
    assert metrics, metrics
    assert abs(metrics['content'] - metrics['block']) < 1.5, metrics
    assert abs(metrics['content'] - metrics['text']) < 1.5, metrics


def assert_attachment_layout(row):
    # The message, composer, editor and queue use the same attachment chip.
    # A chip must stay on one line, inside its container, and must not leave a
    # tail after the last visible text.
    layout = row.evaluate("""row => {
      const bubbles = [...row.querySelectorAll('.bubble')];
      const editor = row.querySelector('.attachment-editor');
      const host = bubbles.length ? bubbles : [editor, row].filter(Boolean);
      const chips = [...row.querySelectorAll('.attachment-ref-chip')];
      const docOverflow = document.documentElement.scrollWidth > innerWidth;
      const chipOverflow = chips.some(chip => chip.scrollWidth > chip.clientWidth + 1);
      const multiline = chips.some(chip => chip.getBoundingClientRect().height > 32);
      const outside = chips.some(chip => {
        const rect = chip.getBoundingClientRect();
        return host.some(node => {
          const bounds = node.getBoundingClientRect();
          return rect.left < bounds.left - 1 || rect.right > bounds.right + 1;
        });
      });
      return { docOverflow, chipOverflow, multiline, outside };
    }""")
    assert not any(layout.values()), layout


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    errors = []
    # Use Chromium's real clipboard across separate workbench windows.
    context = browser.new_context()
    context.add_init_script(bridge)
    source, target = context.new_page(), context.new_page()
    for tab, engine in [(source, 'codex'), (target, 'kimi')]:
        tab.set_default_timeout(5000)
        tab.on('pageerror', lambda error: errors.append(str(error)))
        tab.goto(url.replace('harness=codex', 'harness=' + engine), wait_until='networkidle')
        tab.wait_for_function('uiReady')
    source.bring_to_front()
    source.evaluate("""paths => {
      addAttachments(paths);
      input.value = '图[Attachment #2]和[Attachment #1]再看[Attachment #2]';
      composerEditor.sync(true);
      composerEditor.focus(0, input.value.length);
    }""", [files[1], files[2]])
    source.locator('#inputCard .attachment-ref-chip').first.click()
    source.keyboard.press('Control+c')
    target.bring_to_front()
    target.locator('#input').press('Control+v')
    expect(target.locator('#input')).to_have_value('[Attachment #1]')
    assert target.evaluate('attachments.map(f => f.path)') == [files[2]]
    target.keyboard.press('Control+z')
    expect(target.locator('#input')).to_have_value('')
    assert target.evaluate('attachments.length') == 0
    source.bring_to_front()
    source.evaluate('composerEditor.focus(0, input.value.length)')
    source.keyboard.press('Control+c')
    assert source.evaluate('attachments.length') == 2
    target.bring_to_front()
    target.evaluate("path => addAttachments([path])", files[0])
    target.keyboard.press('Control+v')
    mixed = '[Attachment #1]图[Attachment #2]和[Attachment #3]再看[Attachment #2]'
    expect(target.locator('#input')).to_have_value(mixed)
    assert target.evaluate('attachments.map(f => f.path)') == [files[0], files[2], files[1]]
    target.keyboard.press('Control+z')
    assert target.evaluate('attachments.length') == 1
    source.bring_to_front()
    source.evaluate('composerEditor.focus(0, input.value.length)')
    source.keyboard.press('Control+x')
    assert source.evaluate('attachments.length') == 0
    source.close()
    target.bring_to_front()
    target.evaluate('composerEditor.focus(input.value.length)')
    target.keyboard.press('Control+v')
    expect(target.locator('#input')).to_have_value(mixed)
    target.keyboard.press('Control+v')
    assert target.evaluate('attachments.length') == 3
    target.locator('#send').click()
    target.wait_for_function('Boolean(window.sentPayload)')
    assert target.evaluate('sentPayload.attachments.map(f => f.path)') == [files[0], files[2], files[1]]
    context.close()
    for width, height, theme in [(1440, 900, 'light'), (960, 640, 'dark'), (390, 844, 'light'), (844, 390, 'dark')]:
        page = browser.new_page(viewport={'width': width, 'height': height}, color_scheme=theme)
        page.set_default_timeout(5000)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(bridge)
        page.goto(url, wait_until='networkidle')
        page.wait_for_function('uiReady')
        page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
        page.evaluate("paths => addAttachments(paths)", files[:3])
        page.evaluate("addAttachments(['D:/Fixture/package.7z'])")
        expect(page.locator('#attachCheck')).to_have_count(0)
        plain = page.locator('#input')
        rich = page.locator('#inputCard .attachment-editor')
        tags = rich.locator('.attachment-ref-chip')
        expect(tags).to_have_count(4)
        expect(plain).to_be_hidden()
        expect(page.locator('#attachRow')).to_have_count(0)
        expect(page.locator('#attachToggle')).to_have_count(0)
        chip_image = tags.first.locator('.attachment-ref-icon img')
        expect(chip_image).to_be_visible()
        tags.first.hover()
        expect(chip_image).to_be_hidden()
        expect(tags.first.locator('.attachment-ref-remove')).to_be_visible()
        expect(page.locator('#send')).to_be_enabled()
        expect(plain).to_have_value('[Attachment #1][Attachment #2][Attachment #3][Attachment #4]')
        expect(tags.locator('.attachment-ref-number')).to_have_count(0)
        expect(tags.first).to_have_attribute('data-attachment-number', '1')
        expect(tags.last).to_have_attribute('data-attachment-number', '4')
        expect(tags.last.locator('.attachment-ref-name')).to_have_text('package.7z')
        assert '[Attachment' not in rich.inner_text()
        tags.nth(1).click()
        page.keyboard.press('Control+x')
        expect(tags).to_have_count(3)
        expect(page.locator('#inputCard .attachment-editor-detached')).to_have_count(0)
        tags.last.click()
        page.keyboard.press('Delete')
        expect(tags).to_have_count(2)
        page.evaluate("""() => {
          input.value = '把[Attachment #1]改成[Attachment #2]这样。';
          composerEditor.sync(true);
        }""")
        expect(plain).to_have_value('把[Attachment #1]改成[Attachment #2]这样。')
        # Deleting all text before the first chip must not leave Chrome's
        # placeholder <br> behind and push later text onto a second line.
        expect(plain).to_have_value('把[Attachment #1]改成[Attachment #2]这样。')
        page.evaluate("""() => {
          const input = document.querySelector('#input');
          const at = input.value.indexOf('[Attachment #1]');
          const before = input.value.slice(0, at);
          const range = document.createRange();
          const walker = document.createTreeWalker(document.querySelector('#inputCard .attachment-editor'), NodeFilter.SHOW_TEXT);
          const node = walker.nextNode();
          range.setStart(node, 0);
          range.setEnd(node, before.length);
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        }""")
        page.keyboard.press('Backspace')
        expect(plain).to_have_value('[Attachment #1]改成[Attachment #2]这样。')
        page.keyboard.insert_text('把')
        expect(plain).to_have_value('把[Attachment #1]改成[Attachment #2]这样。')
        rich.focus()
        page.evaluate("""() => {
          const editor = document.querySelector('#inputCard .attachment-editor');
          const chip = editor.querySelector('.attachment-ref-chip');
          const range = document.createRange();
          range.setStart(editor, 0);
          range.setEndBefore(chip);
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        }""")
        page.keyboard.press('Delete')
        assert '\n' not in page.evaluate('input.value')
        expect(plain).to_have_value('[Attachment #1]改成[Attachment #2]这样。')
        page.keyboard.insert_text('把')
        expect(plain).to_have_value('把[Attachment #1]改成[Attachment #2]这样。')
        assert '\n' not in page.evaluate('input.value')
        # A real newline before a chip must still survive the same cleanup.
        page.evaluate("""() => {
          input.value = '首行\\n' + input.value;
          composerEditor.sync(true);
        }""")
        expect(plain).to_have_value('首行\n把[Attachment #1]改成[Attachment #2]这样。')
        assert rich.inner_text().startswith('首行')
        page.evaluate("""() => {
          input.value = input.value.replace(/^首行\\n/, '');
          composerEditor.sync(true);
        }""")
        expect(plain).to_have_value('把[Attachment #1]改成[Attachment #2]这样。')
        page.locator('#inputCard').screenshot(path=str(output / f'attachment-composer-{width}.png'), animations='disabled')
        # Removing the second file closes its number up and rebases the last
        # reference from #3 to #2. The editor undo restores the full set.
        page.evaluate("composerEditor.focus(input.value.length); addAttachments(['D:/Fixture/package.7z'])")
        expect(tags).to_have_count(3)
        tags.nth(1).hover()
        tags.nth(1).locator('.attachment-ref-remove').click()
        expect(tags).to_have_count(2)
        assert tags.evaluate_all('els => els.map(el => el.dataset.attachmentNumber)') == ['1', '2']
        page.keyboard.press('Control+z')
        expect(tags).to_have_count(3)
        page.keyboard.press('Control+End')
        page.keyboard.press('Shift+Enter')
        page.keyboard.insert_text('保留快捷键。')
        expect(plain).to_have_value('把[Attachment #1]改成[Attachment #2]这样。[Attachment #3]\n保留快捷键。')
        page.evaluate('saveDraft()')
        page.reload(wait_until='networkidle')
        page.wait_for_function('uiReady')
        expect(tags).to_have_count(3)
        expect(page.locator('#attachRow')).to_have_count(0)
        rich.focus()
        page.keyboard.press('Enter')
        page.wait_for_function('Boolean(window.sentPayload)')
        sent = page.evaluate('window.sentPayload')
        assert sent['displayText'] == '把[Attachment #1]改成[Attachment #2]这样。[Attachment #3]\n保留快捷键。'
        assert 'notes.pdf' not in sent['prompt']
        assert [file['attachmentNumber'] for file in sent['attachments']] == [1, 2, 3]
        assert [file['path'] for file in sent['attachments']] == [files[0], files[2]] + ['D:/Fixture/package.7z']
        expect(plain).to_be_visible()
        expect(plain).to_have_value('')
        bubble = page.locator('#chat .msg-user .bubble').last
        chips = bubble.locator('.attachment-ref-chip')
        expect(chips).to_have_count(3)
        expect(chips.locator('.attachment-ref-number')).to_have_count(0)
        assert_aligned(chips.first)
        assert_aligned(chips.last)
        page.locator('#chat .msg-user').last.screenshot(path=str(output / f'attachment-message-{width}.png'), animations='disabled')
        chips.nth(1).locator('.attachment-ref-name').click()
        expect(page.locator('#fileViewer')).to_be_visible()
        expect(page.locator('#fileViewerTitle')).to_have_text(files[2].split('/')[-1])
        expect(page.locator('#fileViewer .file-preview-image img')).to_be_visible()
        page.locator('#fileViewerClose').click()
        chips.first.press('Enter')
        expect(page.locator('#fileViewerTitle')).to_have_text('icon-256.png')
        page.locator('#fileViewerClose').click()
        chips.last.locator('.attachment-ref-name').click()
        expect(page.locator('#fileViewerTitle')).to_have_text('package.7z')
        page.locator('#fileViewerClose').click()
        assert page.evaluate('opened') == [files[2], files[0], 'D:/Fixture/package.7z']
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        if width >= 960:
            page.evaluate("""([path, name]) => addUser(
              '[Attachment #1] 我想和你讨论一下这个问题和方案',
              [{attachmentNumber:1, name, path, kind:'image'}], {seq:6})""",
                          [files[2], files[2].split('/')[-1]])
            row = page.locator('#chat .msg-user').last
            page.wait_for_timeout(50)
            assert_chip_flush(row.locator('.bubble'))
        page.evaluate("""() => {
          const long = 'pasted-image-1797430231383-78b1b0b4-6254-49e0-9e65-be804b145246.png';
          addUser('[Attachment #1] 好', [{attachmentNumber:1, name:long, path:'D:/Fixture/' + long, kind:'image'}]);
        }""")
        assert_attachment_layout(page.locator('#chat .msg-user').last)
        page.close()

    # A restored message may predate continuous numbering. Exercise adjacent,
    # repeated, mixed-language and nested mentions with the actual Markdown parser.
    page = browser.new_page(viewport={'width': 1360, 'height': 850})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto(url, wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.evaluate("""() => {
      CamelliaI18n.setLanguage('zh-CN');
      const files = [2, 3, 4].map(n => ({attachmentNumber:n, name:'截图.png', isImage:true, path:'D:/'+n+'/截图.png'}));
      addUser('[Attachment #2] [Attachment #3]现在有三个问题。\\n参考 [Attachment #4]workbuddy 的做法。\\n**【附件 2】** 和 \x60[Attachment #3]\x60 以及 [Attachment #9]',files,{seq:5,scrollToBottom:true});
      // A file-only message deliberately renders no separate attachment tray.
      // Its name remains available through the edit source and engine prompt.
      const long = 'pasted-image-1797430231383-78b1b0b4-6254-49e0-9e65-be804b145246.png';
      window.longAttachment = {attachmentNumber:2, name:long, isImage:true, path:'D:/2/' + long};
    }""")
    row = page.locator('#chat .msg-user').last
    chips = row.locator('.bubble .attachment-ref-chip')
    expect(chips.locator('.attachment-ref-number')).to_have_count(0)
    assert chips.evaluate_all('els => els.map(el => el.dataset.attachmentNumber)') == ['2', '3', '4', '2']
    expect(row.locator('code')).to_have_text('[Attachment #3]')
    expect(row).to_contain_text('[Attachment #9]')
    for size in [14, 16, 20]:
        row.locator('.bubble').evaluate('(el,size)=>el.style.fontSize=size+"px"', size)
        assert_aligned(chips.nth(1))
        assert_aligned(chips.nth(2))
    row.screenshot(path=str(output / 'attachment-history.png'), animations='disabled')
    for i, number in enumerate([2, 3, 4, 2]):
        chips.nth(i).press('Space') if i % 2 else chips.nth(i).click()
        expect(page.locator('#fileViewer')).to_be_visible()
        assert page.evaluate('opened.at(-1)') == f'D:/{number}/截图.png'
        page.locator('#fileViewerClose').click()
    row.evaluate('el=>beginMessageEdit(el)')
    editor = row.locator('.message-editor .attachment-editor')
    expect(editor).to_be_visible()
    expect(row.locator('.message-edit-attach')).to_have_count(0)
    page.evaluate("addAttachments(['D:/Fixture/from-draft.txt']); composerEditor.focus(0, input.value.length)")
    page.keyboard.press('Control+x')
    editor.press('Control+End')
    page.keyboard.press('Control+v')
    expect(editor.locator('.attachment-ref-name').filter(has_text='from-draft.txt')).to_have_count(1)
    page.keyboard.press('Control+z')
    expect(editor.locator('.attachment-ref-name').filter(has_text='from-draft.txt')).to_have_count(0)
    page.evaluate("""() => {
      const data=new DataTransfer();
      data.items.add(new File([new Uint8Array([37,80,68,70])],'edited.pdf',{type:'application/pdf'}));
      document.querySelector('.message-editor .attachment-editor')
        .dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
    }""")
    page.wait_for_function("editingMessage?.attachments?.some(file => file.name === 'edited.pdf')")
    assert page.evaluate("editingMessage.div.messageData.attachments.some(file => file.name === 'edited.pdf')") is False
    expect(row.locator('.message-editor .attachment-ref-name').filter(has_text='edited.pdf')).to_be_visible()
    page.evaluate("""() => {
      const data=new DataTransfer();
      data.items.add(new File([new Uint8Array([37,80,68,70])],'dropped.pdf',{type:'application/pdf'}));
      document.querySelector('.message-editor')
        .dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
    }""")
    page.wait_for_function("editingMessage?.attachments?.some(file => file.name === 'dropped.pdf')")
    expect(row.locator('.message-editor .attachment-ref-name').filter(has_text='dropped.pdf')).to_be_visible()
    # Keyboard-delete a legacy attachment without relying on the mouse remove
    # button, then confirm cancel restores the original transcript row.
    row.locator('.message-editor .attachment-editor-detached .attachment-ref-chip').first.focus()
    page.keyboard.press('Backspace')
    assert page.evaluate("editingMessage.attachments.length") == 4
    row.locator('.message-edit-buttons > button[type="button"]').click()
    expect(row.locator('.message-editor')).to_have_count(0)
    assert page.evaluate("editingMessage === null")
    expect(chips).to_have_count(4)
    row.evaluate('el=>beginMessageEdit(el)')
    editor = row.locator('.message-editor .attachment-editor')
    expect(editor).to_be_visible()
    editor.press('Control+End')
    page.keyboard.insert_text('补充')
    editor.press('Escape')
    expect(editor).to_have_count(0)
    expect(chips).to_have_count(4)
    row.evaluate('el=>beginMessageEdit(el)')
    editor = row.locator('.message-editor .attachment-editor')
    expect(editor).to_be_visible()
    page.evaluate("""() => {
      const data=new DataTransfer();
      data.items.add(new File([new Uint8Array([37,80,68,70])],'sent-edit.pdf',{type:'application/pdf'}));
      document.querySelector('.message-editor .attachment-editor')
        .dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
    }""")
    page.wait_for_function("editingMessage?.attachments?.some(file => file.name === 'sent-edit.pdf')")
    row.locator('.message-editor button.primary').click()
    page.wait_for_function('Boolean(window.sentPayload)')
    assert page.evaluate("sentPayload.attachments.some(file => file.name === 'sent-edit.pdf')")
    expect(row.locator('.message-editor')).to_have_count(0)
    page.evaluate('running=false; sending=false; updateConversationControls(); updateSendEnabled()')
    # Two clipboard writes finish out of order while the user keeps typing.
    page.evaluate("""() => {
      window.saves=[];
      dshDesktop.saveClipboardImage=()=>new Promise(resolve=>saves.push(resolve));
      window.pasteImage=()=>{
        const data=new DataTransfer();
        data.items.add(new File(['x'],'clip.png',{type:'image/png'}));
        composerEditor.active().dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
      };
      input.value='前后'; input.focus(); input.setSelectionRange(1,1);
      pasteImage(); pasteImage();
    }""")
    page.wait_for_function('saves.length===2')
    page.keyboard.insert_text('字')
    page.evaluate("saves[1]({ok:true,attachment:{path:'D:/second.png'}})")
    page.evaluate("saves[0]({ok:true,attachment:{path:'D:/first.png'}})")
    plain = page.locator('#input')
    rich = page.locator('#inputCard .attachment-editor')
    expect(plain).to_have_value('前[Attachment #1][Attachment #2]字后')
    expect(rich.locator('.attachment-ref-name')).to_have_text([
        'first.png',
        'second.png',
    ])
    expect(rich.locator('.attachment-ref-number')).to_have_count(0)
    rich.locator('.attachment-ref-chip').first.hover()
    tooltip = page.locator('#camelliaTooltip')
    page.wait_for_selector('#camelliaTooltip .attachment-hover-preview')
    expect(tooltip).to_be_visible()
    page.keyboard.insert_text('续')
    expect(plain).to_have_value('前[Attachment #1][Attachment #2]字续后')
    rich.press('Control+a')
    rich.press('Control+x')
    expect(page.locator('#inputCard .attachment-ref-chip')).to_have_count(0)
    expect(plain).to_have_value('')
    assert page.evaluate('attachments.length') == 0
    rich.press('Control+z')
    expect(plain).to_have_value('前[Attachment #1][Attachment #2]字续后')
    assert page.evaluate('attachments.map(file => file.path)') == ['D:/first.png', 'D:/second.png']
    first_chip = rich.locator('.attachment-ref-chip').first
    expect(first_chip).to_have_attribute('data-tooltip', '')
    first_chip.hover()
    tooltip = page.locator('#camelliaTooltip')
    expect(tooltip).to_be_visible()
    page.wait_for_selector('#camelliaTooltip .attachment-hover-path')
    assert page.evaluate("document.querySelector('#camelliaTooltip .attachment-hover-path').textContent") == 'D:/first.png'
    page.evaluate("""() => {
      const chip = document.createElement('span');
      chip.className = 'attachment-hover-probe';
      chip.tabIndex = 0;
      chip.textContent = 'notes.txt';
      chip.style.display = 'inline-flex';
      chip.style.margin = '4px';
      document.querySelector('#inputCard').append(chip);
      CamelliaChatControls.attachmentHover(chip, {name:'notes.txt', path:'D:/Fixture/notes.txt'});
    }""")
    file_chip = page.locator('.attachment-hover-probe')
    expect(file_chip).to_have_attribute('data-tooltip', 'D:/Fixture/notes.txt')
    file_chip.hover()
    expect(tooltip).to_have_text('D:/Fixture/notes.txt')
    file_chip.evaluate('el => el.remove()')
    page.evaluate('composerEditor.focus(input.value.length)')
    # A non-image clipboard file is persisted and inserted through the same
    # attachment path as the native picker.
    page.evaluate("""() => {
      const data=new DataTransfer();
      data.items.add(new File([new Uint8Array([37,80,68,70])],'brief.pdf',{type:'application/pdf'}));
      composerEditor.active().dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
    }""")
    page.wait_for_function("attachments.some(file => file.name === 'brief.pdf')")
    assert page.evaluate('pastedFile.name') == 'brief.pdf'
    assert page.evaluate('pastedFile.type') == 'application/pdf'
    assert page.evaluate("input.value.includes('[Attachment #3]')")
    expect(rich.locator('.attachment-ref-name').filter(has_text='brief.pdf')).to_be_visible()
    # Any format, including a video, is inserted at the caret even when its
    # bytes cannot be previewed in the composer.
    page.evaluate("input.setSelectionRange(input.value.length, input.value.length)")
    page.evaluate("addAttachments(['D:/Fixture/clip.mp4'])")
    expect(page.locator('#inputCard .attachment-editor .attachment-video-button')).to_have_count(1)
    page.locator('#inputCard .attachment-editor .attachment-video-button').click()
    expect(page.locator('#fileViewerBody video')).to_be_visible()
    page.locator('#fileViewerClose').click()
    page.evaluate("""() => {
      input.value = attachments.map((_, index) => `[Attachment #${index + 1}]`).join('');
      composerEditor.sync(true);
    }""")
    chip = page.locator('#inputCard .attachment-editor .attachment-ref-chip').first
    before_remove = page.evaluate('attachments.length')
    chip.hover()
    remove = chip.locator('.attachment-ref-remove')
    remove.hover()
    expect(tooltip).to_have_text(page.evaluate('CamelliaI18n.t("Remove")'))
    remove.click()
    assert page.evaluate('attachments.length') == before_remove - 1
    rich.press('Control+a')
    rich.press('Backspace')
    expect(page.locator('#inputCard .attachment-ref-chip')).to_have_count(0)
    expect(plain).to_be_visible()
    expect(plain).to_have_value('')
    expect(page.locator('#send')).to_be_disabled()
    assert page.evaluate('attachments.length') == 0
    rich.press('Control+z')
    expect(plain).to_have_value(page.evaluate('attachments.map((_, index) => `[Attachment #${index + 1}]`).join("")'))
    assert page.evaluate('attachments.length') > 0
    expect(page.locator('#send')).to_be_enabled()
    page.locator('#send').click()
    page.wait_for_function('Boolean(window.sentPayload)')
    sent_paths = [f['path'] for f in page.evaluate('sentPayload.attachments')]
    sent_row = page.locator('#chat .msg-user').last
    expect(sent_row.locator('.attchips, .attchip-inline')).to_have_count(0)
    expect(sent_row.locator('.bubble')).to_have_count(1)
    assert page.evaluate('sentPayload.attachments.length') == len(sent_paths)
    page.close()
    browser.close()
    assert not errors, errors
print('PASS: atomic attachment references, hidden chip numbers, optional files, editing, alignment and preview')
