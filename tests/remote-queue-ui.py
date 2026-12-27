"""Desktop rendering of the computer-owned mixed message queue. No model calls."""
import ast
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
module = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
fixture = ast.literal_eval(next(node.value for node in module.body if isinstance(node, ast.Assign)
                                and any(isinstance(target, ast.Name) and target.id == 'fixture' for target in node.targets)))
node = next(node for node in module.body if isinstance(node, ast.Assign)
            and any(isinstance(target, ast.Name) and target.id == 'bridge' for target in node.targets))
bridge = ast.literal_eval(node.value.func.value).replace('FIXTURE', json.dumps(fixture))
bridge += r"""
window.queueState = {queue: [
  {id:'d1',source:'desktop',text:'Computer queued first',state:'queued',at:1,order:1,attachments:[{name:'desktop.txt',path:'D:/Fixture/desktop.txt'}]},
  {id:'q1',source:'mobile',text:'Review the completed results <img src=x onerror=alert(1)>',state:'queued',at:2,order:2,attachments:[{name:'notes.txt'}]},
  {id:'q2',source:'mobile',text:'Package the final files',state:'paused',at:3,order:3,attachments:[]}
],queueVersion:1};
window.queueCommands = [];
window.savedQueueEdit = null;
window.dshDesktop.onConversationEvent = fn => { window.deliverQueueEvent=fn; };
window.dshDesktop.pickAttachments = async () => ({canceled:false,paths:['D:/Fixture/queued-added.txt']});
window.dshDesktop.saveClipboardImage = async ({type,bytes}) => {
  window.savedClipboardImage={type,bytes:[...bytes]};
  return {ok:true,attachment:{path:'D:/Fixture/queued-pasted.png',name:'queued-pasted.png',isImage:true}};
};
window.dshDesktop.saveClipboardFile = async ({name,type,bytes}) => {
  window.savedClipboardFile={name,type,bytes:[...bytes]};
  return {ok:true,attachment:{path:'D:/Fixture/'+name,name,isImage:type.startsWith('image/'),
    isVideo:type.startsWith('video/'),isText:type.startsWith('text/')}};
};
window.dshDesktop.savePastedText = async ({text}) => {
  window.savedQueuePasteText=text;
  return {ok:true,attachment:{path:'D:/Fixture/queued-pasted.txt',name:'queued-pasted.txt',isText:true}};
};
const originalCommand = window.dshDesktop.conversationCommand;
window.dshDesktop.conversationCommand = async request => {
  const {action,payload} = request;
  if (action==='load-session') return {...await originalCommand(request),id:payload,
    remoteQueue:payload==='shared-fixture'?queueState:{queue:[],queueVersion:queueState.queueVersion}};
  if (action==='message-queue-add') {
    queueState.queue.push({id:'d2',source:'desktop',text:payload.displayText,state:'queued',
      at:Date.now(),order:Date.now(),attachments:payload.attachments||[]});
    queueState.queueVersion++;
    return {ok:true,state:'queued',queueId:'d2',...queueState};
  }
  if (action==='message-queue-edit') {
    queueCommands.push(request);
    const entry=queueState.queue.find(entry=>entry.id===payload.queueId);
    if(payload.action==='begin') {
      if(!entry || entry.text!==payload.expectedText) return {ok:false,error:'Queued message changed; refresh before editing it'};
      if(entry.state==='starting') return {ok:false,error:'This message is already starting'};
      entry.state='editing'; entry.editToken='token-'+payload.queueId; entry.editingBy='mobile';
      queueState.queueVersion++;
      return {ok:true,editToken:entry.editToken,...queueState};
    }
    if(payload.action==='save') {
      if(!entry || entry.editToken!==payload.editToken) return {ok:false,error:'This edit is no longer active; reopen the message before saving'};
      savedQueueEdit=payload;
      entry.text=payload.prompt.trim(); entry.state='queued'; delete entry.editToken; delete entry.editingBy;
      if(payload.attachments) entry.attachments=payload.attachments;
      queueState.queueVersion++;
      return {ok:true,...queueState};
    }
    if(payload.action==='cancel') {
      if(entry && entry.editToken===payload.editToken) { entry.state='queued'; delete entry.editToken; delete entry.editingBy; queueState.queueVersion++; }
      return {ok:true,...queueState};
    }
    if(!entry || entry.text!==payload.expectedText) return {ok:false,error:'Queued message changed; refresh before editing it'};
    entry.text=payload.prompt.trim();
    queueState.queueVersion++;
    return {ok:true,...queueState};
  }
  if (action==='message-queue-edit-begin' || action==='message-queue-edit-save' || action==='message-queue-edit-cancel') {
    queueCommands.push(request);
    const entry=queueState.queue.find(entry=>entry.id===payload.queueId);
    if(action==='message-queue-edit-begin') {
      if(!entry || entry.text!==payload.expectedText) return {ok:false,error:'Queued message changed; refresh before editing it'};
      if(entry.state==='starting') return {ok:false,error:'This message is already starting'};
      entry.state='editing'; entry.editToken='token-'+payload.queueId; entry.editingBy='mobile';
      queueState.queueVersion++;
      return {ok:true,editToken:entry.editToken,...queueState};
    }
    if(action==='message-queue-edit-save') {
      if(!entry || entry.editToken!==payload.editToken) return {ok:false,error:'This edit is no longer active; reopen the message before saving'};
      savedQueueEdit=payload;
      entry.text=payload.prompt.trim();
      entry.displayText=payload.prompt.replace(/\[Attachment #\d+\]/g,'').trim() || payload.prompt.trim();
      entry.prompt=payload.preparedPrompt;
      if(payload.attachments) entry.attachments=payload.attachments;
      else entry.attachments=entry.attachments||[];
      entry.text=payload.prompt.trim(); entry.state='queued'; delete entry.editToken; delete entry.editingBy;
      queueState.queueVersion++;
      return {ok:true,...queueState};
    }
    if(entry && entry.editToken===payload.editToken) { entry.state='queued'; delete entry.editToken; delete entry.editingBy; queueState.queueVersion++; }
    return {ok:true,...queueState};
  }
  if (action==='message-queue-steer') {
    queueCommands.push(request);
    queueState.queue=queueState.queue.filter(row=>row.id!==payload.queueId);
    queueState.queueVersion++;
    return {ok:true,...queueState};
  }
  if (action.startsWith('remote-queue-')) {
    queueCommands.push(request);
    if(action==='remote-queue-remove') queueState.queue=queueState.queue.filter(row=>row.id!==payload.queueId);
    if(action==='remote-queue-resume') queueState.queue.forEach(row=>row.state='queued');
    queueState.queueVersion++;
    return {ok:true,...queueState};
  }
  return originalCommand(request);
};
"""

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    errors = []
    try:
        for theme in ['light', 'dark']:
            page = browser.new_page(viewport={'width': 1100, 'height': 820}, color_scheme=theme)
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.add_init_script(bridge)
            page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex', wait_until='networkidle')
            page.wait_for_function('uiReady')
            page.locator('[data-sid="shared-fixture"]').click()
            queue = page.locator('#messageQueue')
            expect(queue.locator('.queue-item')).to_have_count(3)
            expect(queue.locator('#messageQueueSummary')).to_have_text('3 queued tasks')
            toggle = queue.locator('#messageQueueToggle')
            expect(toggle).to_have_attribute('aria-label', 'Collapse queue')
            expect(toggle).to_have_attribute('title', 'Collapse queue')
            expect(toggle).to_have_attribute('aria-expanded', 'true')
            assert page.evaluate("document.querySelector('#messageQueue').parentElement===document.querySelector('#inputCard').parentElement && !document.querySelector('#inputCard').contains(document.querySelector('#messageQueue'))")
            composer = page.locator('#inputCard')
            composer_height = composer.bounding_box()['height']
            toggle.click()
            expect(queue.locator('#messageQueueList')).to_be_hidden()
            expect(queue.locator('#messageQueueSummary')).to_have_text('3 queued tasks')
            expect(toggle).to_have_attribute('aria-label', 'Expand queue')
            expect(toggle).to_have_attribute('aria-expanded', 'false')
            assert composer.bounding_box()['height'] == composer_height
            queue.screenshot(path=str(repo / 'artifacts' / f'remote-queue-collapsed-{theme}.png'), animations='disabled')
            toggle.click()
            expect(queue.locator('#messageQueueList')).to_be_visible()
            expect(toggle).to_have_attribute('aria-expanded', 'true')
            assert composer.bounding_box()['height'] == composer_height
            expect(queue).to_contain_text('Mobile queued')
            expect(queue.locator('.queue-text')).to_have_text([
              'Computer queued first',
              'Review the completed results <img src=x onerror=alert(1)>',
              'Package the final files',
            ])
            expect(queue.locator('.queue-text').nth(0)).to_have_attribute('title', 'Computer queued first')
            expect(queue.locator('.queue-text').nth(1)).to_have_attribute('title', 'Review the completed results <img src=x onerror=alert(1)>')
            assert queue.locator('.queue-item').nth(0).get_attribute('data-source') == 'desktop'
            assert queue.locator('.queue-item').nth(1).get_attribute('data-source') == 'mobile'
            expect(queue.locator('.queue-item').nth(0).locator('.queue-index').first).to_have_text('Computer queued 1')
            expect(queue.locator('.queue-item').nth(1).locator('.queue-index').first).to_have_text('Mobile queued 2')
            expect(queue.locator('.queue-item').nth(0).locator('.queue-edit')).to_have_count(1)
            expect(queue.locator('.queue-item').nth(1).locator('.queue-edit')).to_have_count(1)
            expect(queue.locator('.queue-item').nth(1).locator('.queue-steer')).to_have_count(1)
            assert queue.locator('img').count() == 0
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            page.set_viewport_size({'width': 640, 'height': 820})
            expect(queue).to_be_visible()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            assert queue.evaluate('(element) => element.scrollWidth <= element.clientWidth')
            short = queue.locator('.queue-text').nth(0)
            assert short.evaluate('(element) => element.scrollWidth <= element.clientWidth')
            short.hover()
            page.wait_for_timeout(400)
            expect(page.locator('#camelliaTooltip')).to_be_hidden()
            truncated = queue.locator('.queue-text').nth(1)
            assert truncated.evaluate('(element) => element.scrollWidth > element.clientWidth')
            truncated.hover()
            expect(page.locator('#camelliaTooltip')).to_have_text('Review the completed results <img src=x onerror=alert(1)>')
            expect(page.locator('#camelliaTooltip')).not_to_contain_text('notes.txt')
            page.mouse.move(0, 0)
            page.locator('.input-zone').screenshot(path=str(repo / 'artifacts' / f'remote-queue-narrow-{theme}.png'), animations='disabled')
            page.set_viewport_size({'width': 1100, 'height': 820})

            # Editing either source must preserve the composer draft and leave
            # the original entry in place even when the editor is cancelled.
            page.locator('#input').fill('Keep my unsent draft')
            queue.locator('.queue-edit').nth(1).click()
            editor = page.get_by_role('dialog', name='Edit queued message')
            expect(editor).to_contain_text('Mobile queued')
            expect(editor.locator('.attachment-editor-detached .attachment-ref-chip')).to_contain_text('notes.txt')
            assert page.evaluate("document.querySelector('.queue-editor > form > textarea').value") == 'Review the completed results <img src=x onerror=alert(1)>'
            editor.get_by_role('textbox').fill('Phone revised on computer')
            editor.get_by_role('button', name='Cancel', exact=True).click()
            expect(queue.locator('.queue-text').nth(1)).to_have_text('Review the completed results <img src=x onerror=alert(1)>')
            queue.locator('.queue-edit').nth(1).click()
            editor.get_by_role('textbox').fill('Phone revised on computer')
            editor.get_by_role('button', name='Save', exact=True).click()
            expect(editor).to_have_count(0)
            expect(queue.locator('.queue-text').nth(1)).to_have_text('Phone revised on computer')
            expect(page.locator('#input')).to_have_value('Keep my unsent draft')
            assert page.evaluate("queueState.queue[1].source==='mobile' && queueState.queue[1].order===2 && queueState.queue[1].attachments[0].name==='notes.txt'")

            # Pasted files render as inline chips, and saving rebuilds the
            # prompt from the resulting attachment list.
            page.evaluate("queueState.queue[1].state='queued'")
            queue.locator('.queue-edit').nth(1).click()
            expect(editor.locator('.attachment-editor-detached .attachment-ref-chip')).to_contain_text('notes.txt')
            page.evaluate('''() => {
              const area=document.querySelector('.queue-editor .attachment-editor');
              area.focus();
              const selection=getSelection();
              const range=document.createRange();
              range.selectNodeContents(area); range.collapse(false);
              selection.removeAllRanges(); selection.addRange(range);
              const data=new DataTransfer();
              data.items.add(new File([new Uint8Array([1,2,3])],'queued-added.txt',{type:'text/plain'}));
              area.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
            }''')
            page.wait_for_function("document.querySelector('.queue-editor .attachment-editor').textContent.includes('queued-added.txt')")
            expect(editor.locator('.attachment-editor .attachment-ref-chip')).to_contain_text('queued-added.txt')
            editor.locator('.attachment-editor .attachment-ref-chip').click()
            page.keyboard.press('Control+x')
            expect(editor.locator('.attachment-editor .attachment-ref-chip')).to_have_count(0)
            page.keyboard.press('Control+v')
            expect(editor.locator('.attachment-editor .attachment-ref-chip')).to_contain_text('queued-added.txt')
            assert page.evaluate("[...document.querySelectorAll('.queue-editor .attachment-ref-chip')].map(chip=>chip.dataset.tooltip)") == ['notes.txt', 'D:/Fixture/queued-added.txt']
            expect(editor.get_by_role('button', name='Add attachments')).to_have_count(0)
            editor.get_by_role('button', name='Save', exact=True).click()
            expect(editor).to_have_count(0)
            assert page.evaluate("savedQueueEdit.attachments.map(file=>file.name).join(',')") == 'notes.txt,queued-added.txt'
            assert page.evaluate("savedQueueEdit.prompt.includes('[Attachment #2]')")
            assert page.evaluate("savedQueueEdit.preparedPrompt.includes('queued-added.txt')")
            assert page.evaluate("savedQueueEdit.preparedPrompt.includes('/Fixture/notes.txt')") is False

            # The same dropped-bytes path used by "edit my message" must add a
            # queue attachment at the current caret.
            page.evaluate("queueState.queue[1].state='queued'")
            queue.locator('.queue-edit').nth(1).click()
            page.evaluate('''() => {
              const area=document.querySelector('.queue-editor .attachment-editor');
              area.focus();
              const selection=getSelection();
              const range=document.createRange();
              range.selectNodeContents(area); range.collapse(false);
              selection.removeAllRanges(); selection.addRange(range);
              const data=new DataTransfer();
              data.items.add(new File([new Uint8Array([1,2,3])],'dropped.pdf',{type:'application/pdf'}));
              document.querySelector('.queue-editor form')
                .dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
            }''')
            page.wait_for_function("document.querySelector('.queue-editor .attachment-editor').textContent.includes('dropped.pdf')")
            editor.get_by_role('button', name='Cancel', exact=True).click()

            # A legacy file without an inline label stays in the compact tray
            # and Backspace/Delete removes the focused chip without hovering.
            page.evaluate("queueState.queue[1].state='queued'")
            queue.locator('.queue-edit').nth(1).click()
            expect(editor.locator('.attachment-editor-detached .attachment-ref-chip')).to_contain_text('notes.txt')
            editor.locator('.attachment-editor-detached .attachment-ref-chip').focus()
            page.keyboard.press('Backspace')
            expect(editor.locator('.attachment-editor-detached .attachment-ref-chip')).to_have_count(0)
            editor.get_by_role('button', name='Save', exact=True).click()
            expect(editor).to_have_count(0)
            assert page.evaluate("queueState.queue[1].attachments.map(file=>file.name).join(',')") == 'queued-added.txt'
            assert page.evaluate("queueState.queue[1].text.includes('notes.txt')") is False

            # The editor's own paste path adds files at its caret and keeps
            # attachment rows compact.
            page.evaluate("queueState.queue[1].state='queued'")
            queue.locator('.queue-edit').nth(1).click()
            page.evaluate('''() => {
              const area=document.querySelector('.queue-editor .attachment-editor');
              area.focus();
              const selection=getSelection();
              selection.selectAllChildren(area); selection.collapseToEnd();
              const data=new DataTransfer();
              data.items.add(new File([new Uint8Array([137,80,78,71])],'screenshot.png',{type:'image/png'}));
              area.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
            }''')
            page.wait_for_function("document.querySelector('.queue-editor .attachment-editor').textContent.includes('queued-pasted.png')")
            expect(editor.locator('.attachment-ref-chip').last).to_contain_text('queued-pasted.png')
            expect(editor.locator('.attachment-editor .attachment-ref-remove')).to_have_count(0)
            expect(editor.locator('.attachment-ref-name').filter(has_text='queued-pasted.png')).to_be_visible()
            editor.screenshot(path=str(repo / 'artifacts' / f'queue-editor-paste-{theme}.png'), animations='disabled')
            editor.get_by_role('button', name='Save', exact=True).click()
            expect(editor).to_have_count(0)
            assert page.evaluate("savedQueueEdit.attachments.at(-1).name") == 'queued-pasted.png'
            assert page.evaluate("savedQueueEdit.prompt.includes('[Attachment #2]')")
            assert page.evaluate("savedClipboardImage.type") == 'image/png'

            page.evaluate("queueState.queue[1].state='queued'")
            queue.locator('.queue-edit').nth(1).click()
            page.evaluate('''() => {
              const area=document.querySelector('.queue-editor .attachment-editor');
              area.focus();
              const selection=getSelection();
              selection.selectAllChildren(area); selection.collapseToEnd();
              const data=new DataTransfer();
              data.setData('text/plain','长文'.repeat(2600));
              area.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
            }''')
            page.wait_for_function("document.querySelector('.queue-editor .attachment-editor').textContent.includes('queued-pasted.txt')")
            assert page.evaluate("savedQueuePasteText === '长文'.repeat(2600)")
            expect(editor.locator('.queue-editor-status')).to_contain_text('5200')
            editor.get_by_role('button', name='Cancel', exact=True).click()

            # Arbitrary clipboard files use the same path as the native picker.
            for name, mime in [('brief.pdf','application/pdf'), ('report.docx',
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
                ('clip.mp4','video/mp4'), ('main.py','text/x-python')]:
                page.evaluate("queueState.queue[1].state='queued'")
                queue.locator('.queue-edit').nth(1).click()
                page.evaluate('''([name,type]) => {
                  const area=document.querySelector('.queue-editor .attachment-editor');
                  area.focus();
                  const selection=getSelection();
                  selection.selectAllChildren(area); selection.collapseToEnd();
                  const data=new DataTransfer();
                  data.items.add(new File([new Uint8Array([1,2,3])],name,{type}));
                  area.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
                }''', [name, mime])
                page.wait_for_function("name => document.querySelector('.queue-editor .attachment-editor').textContent.includes(name)", arg=name)
                assert page.evaluate("savedClipboardFile.name") == name
                assert page.evaluate("savedClipboardFile.type") == mime
                expect(editor.locator('.attachment-editor .attachment-ref-name').filter(has_text=name)).to_be_visible()
                editor.get_by_role('button', name='Cancel', exact=True).click()

            # A newer edit arriving from the phone wins over the open editor.
            queue.locator('.queue-edit').nth(1).click()
            editor.get_by_role('textbox').fill('Stale overwrite')
            page.evaluate("queueState.queue[1].text='Newer phone edit';queueState.queueVersion++;deliverQueueEvent({type:'conversation:remote-queue',session_id:'shared-fixture',...queueState})")
            editor.get_by_role('button', name='Save', exact=True).click()
            expect(editor).to_have_count(0)
            page.evaluate("queueState.queue[1].state='queued'")
            expect(queue.locator('.queue-text').nth(1)).to_have_text('Stale overwrite')

            resume = queue.get_by_role('button', name='Resume mobile queue')
            assert resume.evaluate('(button) => button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight')
            page.screenshot(path=str(repo / 'artifacts' / f'remote-queue-desktop-{theme}.png'))
            queue.get_by_role('button', name='Resume mobile queue').click()
            expect(queue.get_by_role('button', name='Resume mobile queue')).to_have_count(0)
            queue.get_by_role('button', name='Remove from queue').first.click()
            expect(queue.locator('.queue-item')).to_have_count(2)
            assert page.evaluate('queueCommands.at(-1).payload.sessionId') == 'shared-fixture'
            assert page.evaluate('queueCommands.at(-1).payload.queueId') == 'd1'
            page.evaluate("deliverQueueEvent({type:'conversation:remote-queue',session_id:'shared-fixture',queue:[{id:'stale',text:'stale text',state:'queued',attachments:[]}],queueVersion:1})")
            expect(queue).not_to_contain_text('stale text')
            page.locator('[data-sid="another-session"]').click()
            expect(queue).to_be_hidden()
            page.evaluate("deliverQueueEvent({type:'conversation:remote-queue',session_id:'shared-fixture',...queueState})")
            expect(queue).to_be_hidden()
            page.locator('[data-sid="shared-fixture"]').click()
            expect(queue).to_contain_text('Package the final files')
            page.wait_for_function('!loadingSession')
            page.evaluate("input.value='Computer added now'; queueComposerMessage()")
            expect(queue.locator('.queue-text')).to_have_text([
              'Stale overwrite',
              'Package the final files',
              'Computer added now',
            ])
            expect(queue.locator('.queue-item').nth(2).locator('.queue-index').first).to_have_text('Computer queued 3')
            assert page.evaluate("messageQueue.length") == 0
            queue.locator('.queue-item').nth(2).locator('.queue-edit').click()
            expect(editor).to_contain_text('Computer queued')
            editor.get_by_role('textbox').fill('Computer revised in place')
            editor.get_by_role('button', name='Save', exact=True).click()
            expect(queue.locator('.queue-text').nth(2)).to_have_text('Computer revised in place')
            assert queue.locator('.queue-item').nth(2).get_attribute('data-source') == 'desktop'
            expect(queue.locator('.queue-item')).to_have_count(3)

            page.locator('#input').fill('Keep this draft during insert')
            page.evaluate('running=true; currentRunId=12; updateSendEnabled()')
            expect(queue.locator('.queue-steer').first).to_be_enabled()
            queue.locator('.queue-steer').first.click()
            expect(queue.locator('.queue-item')).to_have_count(2)
            assert page.evaluate("queueCommands.at(-1).action==='message-queue-steer' && queueCommands.at(-1).payload.queueId==='q1' && queueCommands.at(-1).payload.runId===12")
            expect(page.locator('#input')).to_have_value('Keep this draft during insert')
            expect(queue.locator('.queue-text')).to_have_text(['Package the final files', 'Computer revised in place'])
            page.evaluate("queueState.queue[0].state='starting';queueState.queueVersion++;deliverQueueEvent({type:'conversation:remote-queue',session_id:'shared-fixture',...queueState})")
            for button in ['.queue-edit', '.queue-steer', '.queue-remove']:
                expect(queue.locator('.queue-item').first.locator(button)).to_be_disabled()
            page.close()
        assert not errors, errors
    finally:
        browser.close()
print('PASS: separate collapsible queue, stable composer height, narrow layout, mixed-queue source labels, in-place cross-device editing, stale edit conflicts, insert, draft preservation, starting guards, isolation, and both themes')
