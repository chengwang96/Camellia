"""Shared conversation UI, alignment and switch preferences. No model calls."""
import json
import re
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
preview = repo / 'dist/ui-preview'
preview.mkdir(parents=True, exist_ok=True)
fixture = {
    'id': 'shared-fixture', 'title': 'Compare the experiment results', 'origin': 'claude',
    'currentEngine': 'claude', 'workspaceId': None,
    'messages': [{'role': 'user', 'text': 'Check the experiment and record the next steps.'},
                 {'role': 'assistant', 'engine': 'claude', 'text': '## Experiment review\n\nThe results are ready. Next, validate the data and compare the two implementations.'}],
}
bridge = r"""(() => {
  const fixture = FIXTURE;
  window.fixturePreferences = {mode:'direct',warnOnSwitch:false,showOrigin:false};
  window.switches = [];
  window.currentGoal = null;
  window.fixtureConversation = null;
  const engine = new URLSearchParams(location.search).get('harness');
  const fixtureEngine = new URLSearchParams(location.search).get('fixtureHarness') || engine;
  const settings = {model:'fixture-model',permissionMode:'default',connection:'api'};
  window.dshDesktop = {
    sharedConversations:true,
    onLanguageChanged:fn=>{window.changeLanguage=fn;return()=>{};},
    conversationCommand:async ({action,payload}) => {
      const conversation = window.fixtureConversation || {...fixture,currentEngine:fixtureEngine};
      if(action==='list-sessions') return {ok:true,sessions:[{...conversation,mtimeMs:Date.now(),showOrigin:window.fixturePreferences.showOrigin},{...fixture,currentEngine:fixtureEngine,id:'another-session',title:'Another task',mtimeMs:Date.now()}],workspaces:[],pagination:{}};
      if(action==='get-live') return {ok:true,live:null};
      if(action==='task-list') return {ok:true,tasks:[]};
      if(action==='load-session') return {ok:true,...conversation,preferences:window.fixturePreferences,settings};
      if(action==='mark-reply-read') {
        const at = Math.max(conversation.replyReadAt || 0, Math.min(payload.at, conversation.lastReplyAt || 0));
        window.fixtureConversation = {...conversation,replyReadAt:at};
        window.fixtureRead?.({id:payload.id,at});
        return {ok:true,replyReadAt:at};
      }
      if(action==='get-settings') return settings;
      if(action==='goal-get') return {ok:true,goal:window.currentGoal,verification:window.currentGoal?.verification||null};
      if(action==='goal-start') {
        window.goalPayload=payload;
        window.currentGoal={id:'goal-fixture',objective:payload.objective,criterion:payload.criterion||null,sessionId:payload.sessionId,phase:'active',armed:true,elapsedMs:0,activeSince:Date.now(),roundsStarted:0};
        return {ok:true,goal:window.currentGoal};
      }
      if(action==='goal-pause') {
        Object.assign(window.currentGoal,{phase:'paused',armed:false,elapsedMs:window.currentGoal.elapsedMs+Date.now()-window.currentGoal.activeSince,activeSince:null});
        return {ok:true,goal:window.currentGoal};
      }
      if(action==='goal-resume') {Object.assign(window.currentGoal,{phase:'active',armed:true,activeSince:Date.now(),blockedReason:null});return {ok:true,goal:window.currentGoal};}
      if(action==='goal-retry-verification') {window.retriedVerification=(window.retriedVerification||0)+1;return {ok:true,goal:window.currentGoal};}
      if(action==='goal-clear') {window.currentGoal=null;return {ok:true,goal:null};}
      return {ok:true};
    },
    workbenchSettings:async()=>({ok:true,conversations:window.fixturePreferences}),
    conversationSwitch:async payload=>{window.switches.push(payload);return {ok:true};},
    conversationHandoff:async payload=>{window.switches.push(payload);return {ok:true};},
    apiRouterGetState:async()=>({enabled:true,models:['fixture-model']}),
    onConversationEvent:()=>{},onConversationGoal:fn=>{window.deliverGoal=goal=>{window.currentGoal=goal;fn(goal);};},onConversationStatus:()=>{},
    onEngineSettingsChanged:()=>{},onApiRouterState:()=>{},onNetworkHealth:()=>{},onHarnessNavigate:()=>{},openSettingsWindow:()=>{},
    previewFile:async()=>({ok:false,error:'fixture'}),openFileExternally:async()=>({ok:true}),
  };
})();""".replace('FIXTURE', json.dumps(fixture))

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    errors = []
    for width, height, theme in [(1440, 900, 'light'), (960, 720, 'dark')]:
        rects = []
        for engine in ['claude', 'codex', 'dsh', 'kimi', 'antigravity']:
            page = browser.new_page(viewport={'width': width, 'height': height}, color_scheme=theme)
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.add_init_script(bridge)
            page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+f'?harness={engine}', wait_until='networkidle')
            page.wait_for_function('uiReady')
            expect(page.locator('#composerMetrics')).to_be_hidden()
            expect(page.locator('#composerSpeed')).to_be_hidden()
            expect(page.locator('#composerTokens')).to_be_hidden()
            expect(page.locator('#handoffBtn')).to_have_count(0)
            assert page.locator('.logo-icon img').evaluate('(img) => img.complete && img.naturalWidth > 0'), engine
            empty = page.locator('#inputCard').bounding_box()
            centering = page.evaluate("""() => {
              const header = document.querySelector('.main-header').getBoundingClientRect();
              const main = document.querySelector('.main').getBoundingClientRect();
              const transcript = document.querySelector('.chat-scroll').getBoundingClientRect();
              const composer = document.querySelector('.input-zone').getBoundingClientRect();
              return {above: transcript.top - header.bottom, below: main.bottom - composer.bottom};
            }""")
            assert abs(centering['above'] - centering['below']) < 1, (engine, centering)
            page.evaluate("""engine => {
              const fixtureEngine = new URLSearchParams(location.search).get('fixtureHarness') || engine;
              window.fixtureRead = read => window.fixtureReads.push(read);
              window.fixtureReads = [];
              window.fixtureConversation = {id:'shared-fixture',title:'Unread reply',origin:'claude',
                currentEngine:fixtureEngine,workspaceId:null,lastReplyAt:2000,replyReadAt:0,mtimeMs:2000,
                messages:[{role:'user',seq:1,text:'Check the experiment.'},
                  {role:'assistant',seq:2,engine:fixtureEngine,text:'Experiment review'}]};
            }""", engine)
            page.locator('[data-sid="shared-fixture"]').click()
            expect(page.locator('#chat')).to_contain_text('Experiment review')
            assert page.locator('#composerMetrics').evaluate('el => el.hidden || getComputedStyle(el).visibility === "hidden"')
            dock_hidden = page.locator('#inputCard').bounding_box()
            page.evaluate("setComposerMetrics({main:{input_tokens:100000,output_tokens:500}})")
            expect(page.locator('#composerTokens')).to_be_visible()
            expect(page.locator('#composerMetrics')).to_be_visible()
            dock_visible = page.locator('#inputCard').bounding_box()
            assert abs(dock_hidden['y'] - dock_visible['y']) < 1, (engine, dock_hidden, dock_visible)
            assert page.evaluate("getComputedStyle(document.querySelector('#composerMetrics')).display") == 'flex'
            page.evaluate("setRunning(true)")
            expect(page.locator('#composerSpeed')).to_be_visible()
            expect(page.locator('#composerSpeedText')).to_have_text('Generating…')
            generating = page.locator('#inputCard').bounding_box()
            assert abs(dock_visible['y'] - generating['y']) < 1, (engine, dock_visible, generating)
            page.evaluate("setRunning(false)")
            page.wait_for_function('fixtureReads.length === 1')
            assert page.evaluate('fixtureReads[0]') == {'id': 'shared-fixture', 'at': 2000}
            expect(page.locator('[data-sid="shared-fixture"] .session-item-time')).not_to_contain_text('Unread reply')
            assert page.locator('.turn-avatar img').evaluate_all('(images) => images.every(img => img.complete && img.naturalWidth > 0)'), engine
            expect(page.locator('#conversationOrigin')).to_be_hidden()
            expect(page.locator('#handoffStop')).to_be_hidden()
            active = page.locator('#inputCard').bounding_box()
            rects.append((empty, active))
            assert active['y'] > empty['y'], (engine, empty, active)
            assert abs(empty['height'] - active['height']) < 1, (engine, empty, active)
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            page.screenshot(path=str(preview/f'shared-{engine}-{theme}.png'), animations='disabled')
            page.locator('#input').fill('/goal')
            page.locator('#input').press('Enter')
            expect(page.locator('#goalChipRow')).to_be_visible()
            expect(page.locator('#goalToggle')).to_have_attribute('aria-pressed','true')
            assert 'goal' in page.locator('#input').get_attribute('placeholder').lower()
            objective = 'Complete the experiment, compare the implementations, and verify the final results.'
            page.locator('#input').fill(objective)
            page.locator('#input').press('Enter')
            assert page.evaluate('goalPayload.sessionId') == 'shared-fixture'
            assert page.evaluate('goalPayload.objective') == objective
            assert page.evaluate('!("maxRounds" in goalPayload)')
            expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('Goal ·')
            page.evaluate('deliverGoal({...currentGoal,elapsedMs:51339000,activeSince:Date.now()})')
            expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('14h 15m')
            page.locator('#inputCard').screenshot(path=str(preview/f'goal-{engine}-{theme}.png'))
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            page.locator('#goalChipRow .goal-chip').first.click()
            expect(page.locator('.dsh-pop')).to_contain_text(objective)
            page.locator('.dsh-pop .pop-row',has_text='Pause goal').click()
            expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('Goal paused')
            page.locator('#goalChipRow .goal-chip').first.click()
            page.locator('.dsh-pop .pop-row',has_text='Resume goal').click()
            expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('Goal ·')
            page.evaluate('deliverGoal({...currentGoal,phase:"blocked",armed:false,activeSince:null,blockedReason:{message:"The required dataset is unavailable."}})')
            expect(page.locator('#goalChipRow .goal-chip')).to_have_count(0)
            page.locator('#goalToggle').click()
            expect(page.locator('.dsh-pop')).to_contain_text('dataset is unavailable')
            page.locator('.dsh-pop .pop-row',has_text='Resume goal').click()
            expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('Goal ·')
            page.evaluate('deliverGoal({...currentGoal,phase:"complete",armed:false,activeSince:null})')
            expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('Goal completed')
            page.locator('#goalChipRow .goal-chip').first.click()
            page.locator('.dsh-pop .pop-row',has_text='Remove goal').click()
            expect(page.locator('#goalChipRow')).to_be_hidden()
            expect(page.locator('#goalToggle')).to_have_attribute('aria-pressed','false')
            pending = 'kimi' if engine != 'kimi' else 'codex'
            page.select_option('#engineSwitch', pending)
            expect(page.locator('#switchDialog')).not_to_be_visible()
            expect(page.locator('#engineSwitch')).to_have_value(pending)
            expect(page.locator('#chat .switch-hint')).to_be_visible()
            assert page.evaluate('pendingSwitchFor()') == {'engine': pending, 'mode': 'direct'}
            assert page.evaluate('window.switches.filter(call => !call.navigate).length') == 0
            assert page.evaluate('localStorage.getItem("camellia-chat-pending-switch:shared-fixture")') is not None
            page.evaluate('fixturePreferences.warnOnSwitch = true; fixturePreferences.mode = "markdown"')
            page.select_option('#engineSwitch', 'dsh' if engine != 'dsh' else 'claude')
            expect(page.locator('#switchDialog')).to_be_visible()
            expect(page.locator('#switchMethod')).to_have_value('markdown')
            page.screenshot(path=str(preview/f'handoff-{theme}.png'))
            page.locator('#switchCancel').click()
            expect(page.locator('#engineSwitch')).to_have_value(pending)
            assert page.evaluate('window.switches.filter(call => !call.navigate).length') == 0
            page.evaluate('fixturePreferences.warnOnSwitch = false')
            page.select_option('#engineSwitch', engine)
            page.wait_for_function('pendingSwitchFor() === null')
            expect(page.locator('#engineSwitch')).to_have_value(engine)
            expect(page.locator('#chat .switch-hint')).to_have_count(0)
            page.evaluate('fixturePreferences.showOrigin=true; openHistorySession("shared-fixture")')
            expect(page.locator('#conversationOrigin')).to_be_visible()
            page.locator('#input').fill('Unsent notes for the shared task')
            page.evaluate('addAttachments(["D:/Code/DSH/README.md"])')
            page.locator('[data-sid="another-session"]').click()
            expect(page.locator('#input')).to_have_value('')
            page.locator('#input').fill('A different draft')
            page.locator('[data-sid="shared-fixture"]').click()
            expect(page.locator('#input')).to_have_value('Unsent notes for the shared task[Attachment #1]')
            expect(page.locator('#inputCard .attachment-ref-chip')).to_contain_text('README.md')
            target = 'dsh' if engine != 'dsh' else 'kimi'
            page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+f'?harness={target}', wait_until='networkidle')
            page.wait_for_function('uiReady')
            expect(page.locator('#chat')).to_contain_text('Experiment review')
            expect(page.locator('#input')).to_have_value('Unsent notes for the shared task[Attachment #1]')
            expect(page.locator('#inputCard .attachment-ref-chip')).to_contain_text('README.md')
            page.reload(wait_until='networkidle')
            page.wait_for_function('uiReady')
            expect(page.locator('#input')).to_have_value('Unsent notes for the shared task[Attachment #1]')
            page.close()
        for pair in rects:
            for state in (0,1):
                for key in ['x','y','width','height']:
                    assert abs(pair[state][key]-rects[0][state][key]) < 1, (width, key, rects)
    page = browser.new_page(viewport={'width': 1200, 'height': 720})
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.add_init_script(bridge.replace('window.fixturePreferences =', r'fixture.messages[1].text += "\n\nA long experiment transcript with saved reading position.".repeat(160); window.fixturePreferences ='))
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=claude&conversation=shared-fixture', wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.wait_for_function('chatScroll.scrollTop + chatScroll.clientHeight >= chatScroll.scrollHeight - 2')
    page.locator('#input').fill('Keep this draft when reopening history')
    page.evaluate('chatScroll.scrollTop=90; saveDraft()')
    assert page.locator('#chatScroll').evaluate('(el) => el.scrollTop') == 90
    page.locator('[data-sid="another-session"]').click()
    page.wait_for_function('!loadingSession && context.sessionId === "another-session"')
    page.locator('[data-sid="shared-fixture"]').click()
    page.wait_for_function('!loadingSession && context.sessionId === "shared-fixture"')
    page.wait_for_function('chatScroll.scrollTop + chatScroll.clientHeight >= chatScroll.scrollHeight - 2')
    expect(page.locator('#input')).to_have_value('Keep this draft when reopening history')
    page.evaluate('chatScroll.scrollTop=90; saveDraft()')
    page.reload(wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.wait_for_function('chatScroll.scrollTop + chatScroll.clientHeight >= chatScroll.scrollHeight - 2')
    expect(page.locator('#input')).to_have_value('Keep this draft when reopening history')
    page.evaluate('''() => {
      const key = 'camellia-chat-draft:shared-fixture';
      localStorage.setItem(key, JSON.stringify({...JSON.parse(localStorage.getItem(key)), scrollTop: 0, bottom: false}));
    }''')
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex&conversation=shared-fixture', wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.wait_for_function('chatScroll.scrollTop + chatScroll.clientHeight >= chatScroll.scrollHeight - 2')
    expect(page.locator('#input')).to_have_value('Keep this draft when reopening history')
    page.locator('#chatScroll').hover()
    page.mouse.wheel(0, -600)
    page.wait_for_function('chatScroll.scrollTop + chatScroll.clientHeight < chatScroll.scrollHeight - 140')
    page.close()
    # Real renderer with independently running conversations behind the IPC bridge.
    concurrent_bridge = r"""(() => {
      const sessions = new Map(); let serial = 0;
      const engine = new URLSearchParams(location.search).get('harness');
      const settings = {model:'fixture-model',permissionMode:'default',connection:'api'};
      window.actions = [];
      window.pushEvent = event => {
        const s = sessions.get(event.session_id);
        if (s && s.live && event.type !== 'conversation:activity') {
          event.eventSeq = ++s.live.eventSeq; s.live.events.push(event);
          if(event.type==='gui:permission') s.activity=event.questions?.length?'question':'permission';
          if(event.type==='result') {
            s.messages.push({role:'assistant',seq:s.live.userSeq+1,engine:s.currentEngine,text:event.result});
            s.live=null; s.activity=null;
          }
        }
        window.receiveEvent(event);
        if (s) window.receiveEvent({type:'conversation:activity',session_id:s.id,engine:s.currentEngine,activity:s.activity});
      };
      window.dshDesktop = {
        sharedConversations:true,
        onLanguageChanged:()=>()=>{}, onEngineSettingsChanged:()=>{}, onApiRouterState:()=>{}, onNetworkHealth:()=>{},
        onConversationEvent:fn=>window.receiveEvent=fn, onConversationGoal:fn=>window.receiveGoal=fn,
        onConversationStatus:fn=>window.receiveStatus=fn,onHarnessNavigate:fn=>window.navigateHarness=fn,
        previewFile:async path=>({ok:true,file:{path,name:path.split(/[\\\\/]/).pop(),kind:'text',text:'Fixture attachment bytes'}}),
        openFileExternally:async()=>({ok:true}),
        apiRouterGetState:async()=>({enabled:true,models:['fixture-model']}),
        workbenchSettings:async()=>({ok:true,conversations:{mode:'direct'}}),
        conversationSwitch:async payload=>{actions.push({action:'switch',payload});return {ok:true};},
        conversationCommand:async ({action,payload})=>{
          actions.push({action,payload});
          if(action==='get-settings') return settings;
          if(action==='list-sessions') return {ok:true,sessions:[...sessions.values()],workspaces:[],pagination:{}};
          if(action==='load-session') {
            const snapshot = {ok:true,...structuredClone(sessions.get(payload)),settings};
            if(window.finishOnLoad===payload) {
              window.finishOnLoad=null;
              snapshot.live.engine = window.finishEngine || snapshot.live.engine || engine;
              pushEvent({type:'assistant',session_id:payload,engine:window.finishEngine||engine,runId:snapshot.live.runId,message:{content:[{type:'text',text:'Finished during navigation'}]}});
              pushEvent({type:'result',subtype:'success',session_id:payload,engine:window.finishEngine||engine,runId:snapshot.live.runId,result:'Finished during navigation'});
            }
            return snapshot;
          }
          if(action==='get-live') return {ok:true,live:sessions.get(payload?.sessionId)?.live || null};
          if(action==='goal-get') return {ok:true,goal:null};
          if(action==='steer') {
            if(engine!=='codex') return {ok:false,error:'This engine connection does not support immediate instructions. Your message has been retained.'};
            if(window.failSteer) return {ok:false,error:'Fixture instruction rejected'};
            const session=sessions.get(payload.sessionId);
            const userSeq=session.messages.at(-1).seq+1;
            session.messages.push({role:'user',seq:userSeq,text:payload.prompt,displayText:payload.displayText,attachments:payload.attachments});
            pushEvent({type:'conversation:steered',session_id:session.id,engine,runId:session.live.runId,userSeq,
              prompt:payload.prompt,displayText:payload.displayText,attachments:payload.attachments});
            return {ok:true,runId:session.live.runId,userSeq};
          }
          if(action==='send') {
            if(window.failQueuedSend) return {ok:false,error:'Fixture queued send rejected'};
            if(window.holdSend===payload.sessionId) {
              const session=sessions.get(payload.sessionId);
              session.activity='running';
              receiveEvent({type:'conversation:activity',session_id:session.id,activity:'running'});
              receiveStatus({sessionId:session.id,text:'Asking the engine to summarize the conversation…'});
              const accepted=await new Promise(resolve=>window.releaseSend=resolve);
              window.holdSend=null;
              session.activity=null;
              receiveStatus({sessionId:session.id,text:''});
              receiveEvent({type:'conversation:activity',session_id:session.id,activity:null});
              if(!accepted) return {ok:false,error:'Fixture compaction canceled'};
            }
            if(payload.editSeq && window.holdEdit) await new Promise(resolve=>window.releaseEdit=resolve);
            if(payload.editSeq && window.failEdit) return {ok:false,error:'Fixture send rejected'};
            const id = payload.sessionId || 'run-' + (++serial);
            const prior=sessions.get(id), runId=++serial;
            const userSeq=(prior?.messages.at(-1)?.seq||0)+1;
            let history=prior?.messages||[];
            if(payload.editSeq) history=history.slice(0,history.findIndex(m=>m.seq===payload.editSeq));
            const live={sessionId:id,workspaceId:null,engine,runId,userSeq,prompt:payload.prompt,displayText:payload.displayText,attachments:payload.attachments,messages:history,events:[],eventSeq:0};
            const s={id,title:payload.displayText||payload.prompt,mtimeMs:Date.now(),currentEngine:engine,activity:'running',messages:[...history,{role:'user',seq:userSeq,text:payload.prompt,displayText:payload.displayText,attachments:payload.attachments}],live};
            sessions.set(id,s);
            receiveEvent({type:'conversation:started',session_id:id,engine,runId,prompt:payload.prompt,
              displayText:payload.displayText,attachments:payload.attachments,userSeq});
            pushEvent({type:'system',subtype:'init',session_id:id,engine,runId});
            pushEvent({type:'stream_event',session_id:id,engine,runId,event:{type:'message_start'}});
            pushEvent({type:'stream_event',session_id:id,engine,runId,event:{type:'content_block_start',index:0,content_block:{type:'text',text:''}}});
            pushEvent({type:'stream_event',session_id:id,engine,runId,event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Streaming '+payload.prompt}}});
            return {ok:true,sessionId:id,runId,userSeq};
          }
          if(action==='cancel') {
            if(window.holdSend===payload.sessionId) {window.releaseSend(false);return {ok:true};}
            const s=sessions.get(payload.sessionId);pushEvent({type:'result',subtype:'stopped',session_id:s.id,engine,runId:s.live.runId,result:'Stopped '+s.title});return {ok:true};
          }
          if(action==='control-respond') {
            if(window.failAnswer) return {ok:false,error:'Fixture answer rejected'};
            if(window.holdAnswer) await new Promise(resolve=>window.releaseAnswer=resolve);
            const s=sessions.get(payload.sessionId);if(!s.live) return {ok:false};
            s.live.events=s.live.events.filter(e=>e.type!=='gui:permission'||e.requestId!==payload.requestId);
            const pending=s.live.events.filter(e=>e.type==='gui:permission');
            s.activity=pending.some(e=>!e.questions?.length)?'permission':pending.length?'question':'running';
            receiveEvent({type:'conversation:activity',session_id:s.id,engine,activity:s.activity});return {ok:true};
          }
          return {ok:true};
        }
      };
      window.sessionFixtures = sessions;
    })();"""
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(concurrent_bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex', wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('#input').fill('Active turn')
    page.locator('#send').click()
    page.wait_for_function('running && !sending')
    stopped_session = page.evaluate('context.sessionId')
    page.locator('#input').fill('Keep this queued message')
    page.locator('#input').press('Alt+Enter')
    expect(page.locator('.queue-text')).to_have_text('Keep this queued message')
    page.locator('#send').click()
    page.wait_for_function('!running && !sending && !conversationActivity')
    expect(page.locator('.queue-resume')).to_be_visible()
    assert page.evaluate('actions.filter(entry=>entry.action==="send").length') == 1
    page.locator(f'[data-sid="{stopped_session}"] .session-more').click()
    expect(page.locator('.dsh-pop .pop-row', has_text='Delete conversation')).to_be_enabled()
    page.keyboard.press('Escape')
    page.locator('#newSessionBtn').click()
    page.evaluate('(id) => openHistorySession(id)', stopped_session)
    page.wait_for_function('(id) => context.sessionId === id && !loadingSession', arg=stopped_session)
    expect(page.locator('.queue-resume')).to_be_visible()
    assert page.evaluate('actions.filter(entry=>entry.action==="send").length') == 1
    page.locator('.queue-resume').click()
    page.wait_for_function('actions.filter(entry=>entry.action==="send").length === 2 && running && !sending')
    assert page.evaluate('actions.filter(entry=>entry.action==="send").at(-1).payload.displayText') == 'Keep this queued message'
    page.close()
    # A remote phone send arrives through the desktop's own live event. It must
    # stay visible in the transcript without drawing a duplicate file tray.
    page = browser.new_page(viewport={'width': 1200, 'height': 720})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(concurrent_bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex&conversation=mobile-remote', wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.evaluate("""() => {
      const attachments = [
        {name:'mobile-photo.png', isImage:true, size:12},
        {name:'mobile-notes.txt', isImage:false, size:18},
      ];
      // Production history rows carry `attachedFiles` names, not host paths.
      // Exercise that real metadata path so the tray cannot depend on paths.
      receiveEvent({type:'conversation:started', session_id:'mobile-remote', engine:'codex', runId:91,
        displayText:'Please review these attachments.', prompt:'Please review these attachments.',
        attachments, userSeq:1});
    }""")
    remote = page.locator('#chat .msg-user').last
    # A phone's prompt usually has no inline attachment numbers. Its two
    # attachments must still be visible on the desktop.
    expect(remote.locator('.message-attachments .attchip')).to_have_count(2)
    assert page.evaluate('''() => {
      const row = document.querySelector('#chat .msg-user');
      const chips = [...row.querySelectorAll('.message-attachments .attchip-name')];
      return chips.map(chip => chip.textContent).join(',') === 'mobile-photo.png,mobile-notes.txt';
    }''')
    assert page.evaluate('document.querySelector("#chat .msg-user").messageData.attachments.length') == 2
    page.close()
    # Long live snapshots reveal saved history before replay finishes, preserve
    # deliberate reading and cannot repaint a session opened after cancellation.
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(concurrent_bridge)
    page.add_init_script(r"""(() => {
      const nativeSetTimeout = window.setTimeout.bind(window);
      window.restoreYieldCallbacks = [];
      window.holdRestoreYield = false;
      window.setTimeout = (callback, delay = 0, ...args) => {
        if(window.holdRestoreYield && delay === 0) {
          window.restoreYieldCallbacks.push(() => callback(...args));
          return -1;
        }
        return nativeSetTimeout(callback, delay, ...args);
      };
      window.releaseRestoreYield = () => {
        for(const callback of window.restoreYieldCallbacks.splice(0)) callback();
      };
    })();""")
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex', wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.evaluate('''async () => {
      const id='long-live', runId=901, events=[];
      for(let index=0;index<60;index++) {
        const tool={type:'gui:tool',session_id:id,engine:'codex',runId,id:'tool-'+index,name:'Read',input:{file_path:'D:/fixture/'+index+'.txt'}};
        events.push({...tool,status:'in_progress',eventSeq:events.length+1});
        events.push({...tool,status:'completed',output:'Result '+index,eventSeq:events.length+1});
      }
      events.push(
        {type:'stream_event',session_id:id,engine:'codex',runId,eventSeq:events.length+1,event:{type:'content_block_start',index:0,content_block:{type:'text',text:''}}},
        {type:'stream_event',session_id:id,engine:'codex',runId,eventSeq:events.length+2,event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Recovered final response'}}},
        {type:'stream_event',session_id:id,engine:'codex',runId,eventSeq:events.length+3,event:{type:'content_block_stop',index:0}}
      );
      events.push({type:'gui:permission',session_id:id,engine:'codex',runId,eventSeq:events.length+1,
        requestId:'late-approval',toolName:'Write',input:{path:'D:/fixture/approved.txt'},
        options:[{kind:'allow_once',optionId:'allow',name:'Allow once'},{kind:'reject_once',optionId:'reject',name:'Deny'}]});
      const history=[
        {role:'user',seq:1,text:'Inspect the long running task'},
        {role:'assistant',seq:2,engine:'codex',text:'Saved history anchor\\n\\n'+'Previous result with enough detail to scroll. '.repeat(80)}
      ];
      const live={sessionId:id,workspaceId:null,engine:'codex',runId,userSeq:3,prompt:'Continue long task',displayText:'Continue long task',attachments:[],messages:history,events,eventSeq:events.length};
      sessionFixtures.set(id,{id,title:id,mtimeMs:Date.now(),currentEngine:'codex',activity:'permission',messages:[...history,{role:'user',seq:3,text:'Continue long task'}],live});
      sessionFixtures.set('idle-live',{id:'idle-live',title:'idle-live',mtimeMs:Date.now(),currentEngine:'codex',activity:null,messages:[{role:'user',seq:1,text:'Idle history anchor'}],live:null});
      await sidebar.load();
      window.holdRestoreYield=true;
      void openHistorySession(id);
    }''')
    page.wait_for_function('restoreYieldCallbacks.length > 0 && replayingLiveSnapshot')
    expect(page.locator('#chatScroll')).to_be_visible()
    expect(page.locator('#chat')).to_contain_text('Saved history anchor')
    expect(page.locator('#chat')).to_contain_text('Continue long task')
    assert page.evaluate('loadingSession') is True
    assert 'history-opening' not in page.locator('#chatScroll').get_attribute('class').split()
    expect(page.locator('#permMask')).to_have_class('perm-mask visible')
    page.locator('#permLater').click()
    page.wait_for_function('chatScroll.scrollTop + chatScroll.clientHeight >= chatScroll.scrollHeight - 2')
    page.locator('#chatScroll').hover()
    page.mouse.wheel(0, -600)
    page.wait_for_function('!followRunOutput')
    reading_top = page.locator('#chatScroll').evaluate('(element) => element.scrollTop')
    page.evaluate('releaseRestoreYield()')
    page.wait_for_function('restoreYieldCallbacks.length > 0')
    assert page.locator('#chatScroll').evaluate('(element) => element.scrollTop') == reading_top
    page.locator('[data-sid="idle-live"]').click()
    page.wait_for_function('context.sessionId === "idle-live" && !loadingSession')
    page.evaluate('releaseRestoreYield()')
    expect(page.locator('#chat')).to_contain_text('Idle history anchor')
    expect(page.locator('#chat')).not_to_contain_text('Recovered final response')
    page.evaluate('window.holdRestoreYield=true; followRunOutput=false; userScrollActive=false; userScrollIntentUntil=performance.now()+10000; void openHistorySession("long-live")')
    page.wait_for_function('restoreYieldCallbacks.length > 0 && replayingLiveSnapshot')
    expect(page.locator('#chatScroll')).to_be_visible()
    page.evaluate('chatScroll.scrollTop=0; chatScroll.dispatchEvent(new Event("scroll"))')
    assert page.evaluate('followRunOutput') is True
    expect(page.locator('#permMask')).to_have_class('perm-mask visible')
    page.locator('#permOptions .perm-allow').click()
    page.wait_for_function('!permRequestId')
    expect(page.locator('#permMask')).not_to_have_class('perm-mask visible')
    answered = page.evaluate('actions.find(action=>action.action==="control-respond").payload')
    assert answered['requestId'] == 'late-approval' and answered['runId'] == 901
    page.evaluate('window.holdRestoreYield=false; releaseRestoreYield()')
    page.wait_for_function('context.sessionId === "long-live" && !loadingSession && !replayingLiveSnapshot')
    expect(page.locator('#chat')).to_contain_text('Recovered final response')
    expect(page.locator('.tool-card')).to_have_count(60)
    expect(page.locator('#permMask')).not_to_have_class('perm-mask visible')
    assert page.evaluate('actions.filter(action=>action.action==="control-respond").length') == 1
    page.wait_for_function('chatScroll.scrollTop + chatScroll.clientHeight >= chatScroll.scrollHeight - 2')
    page.close()
    for finish in ['cancel', 'complete']:
        page = browser.new_page(viewport={'width':1200,'height':820})
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(concurrent_bridge)
        page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex', wait_until='networkidle')
        page.wait_for_function('uiReady')
        page.evaluate('''async () => {
          for(const id of ['pending-a','idle-b']) sessionFixtures.set(id,{id,title:id,mtimeMs:Date.now(),
            currentEngine:'codex',activity:null,messages:[{role:'user',seq:1,text:'History '+id}],live:null});
          await sidebar.load();
        }''')
        page.locator('[data-sid="pending-a"]').click()
        page.wait_for_function('context.sessionId === "pending-a" && !loadingSession')
        page.evaluate('window.holdSend="pending-a"')
        page.locator('#input').fill('Continue pending A')
        page.locator('#send').click()
        page.wait_for_function('typeof releaseSend === "function"')
        expect(page.locator('.turn').last.locator('.run-status')).to_be_visible()
        expect(page.locator('#chat')).to_contain_text('Asking the engine to summarize')
        expect(page.locator('#send')).to_be_enabled()
        expect(page.locator('#modelPill')).to_be_disabled()
        page.locator('[data-sid="idle-b"]').click()
        page.wait_for_function('context.sessionId === "idle-b" && !loadingSession')
        expect(page.locator('#handoffStop')).to_be_hidden()
        expect(page.locator('#modelPill')).to_be_enabled()
        page.locator('#input').fill('Unsent draft in B')
        if finish == 'cancel':
            page.locator('[data-sid="pending-a"]').click()
            page.wait_for_function('context.sessionId === "pending-a" && !loadingSession')
            expect(page.locator('#chat')).to_contain_text('Continue pending A')
            expect(page.locator('#chat')).to_contain_text('Asking the engine to summarize')
            expect(page.locator('#send')).to_be_enabled()
            page.locator('#send').click()
            page.wait_for_function('!pendingConversationSend() && !conversationBusy()')
            expect(page.locator('#input')).to_have_value('')
            expect(page.locator('.failed-send')).to_contain_text('Fixture compaction canceled')
            expect(page.locator('.failed-send > button')).to_have_count(1)
            expect(page.locator('#handoffStop')).to_be_hidden()
            expect(page.locator('#modelPill')).to_be_enabled()
            assert page.evaluate('actions.filter(entry=>entry.action==="send").length') == 1
            assert page.evaluate('actions.find(entry=>entry.action==="cancel").payload') == {'sessionId':'pending-a'}
        else:
            page.evaluate('releaseSend(true)')
            page.wait_for_function('pendingConversationSends.size === 0')
            expect(page.locator('#input')).to_have_value('Unsent draft in B')
            expect(page.locator('#chat')).not_to_contain_text('Streaming Continue pending A')
            assert page.evaluate('!running && currentRunId === null')
            page.locator('[data-sid="pending-a"]').click()
            page.wait_for_function('context.sessionId === "pending-a" && !loadingSession')
            expect(page.locator('#chat')).to_contain_text('Streaming Continue pending A')
            assert page.evaluate('running')
        page.close()
    for finish in ['cancel', 'complete']:
        page = browser.new_page(viewport={'width':1200,'height':820})
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(concurrent_bridge)
        page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex', wait_until='networkidle')
        page.wait_for_function('uiReady')
        page.evaluate('''async () => {
          for(const id of ['edit-a','idle-b']) sessionFixtures.set(id,{id,title:id,mtimeMs:Date.now(),
            currentEngine:'codex',activity:null,messages:[{role:'user',seq:1,text:'History '+id}],live:null});
          await sidebar.load();
        }''')
        page.locator('[data-sid="edit-a"]').click()
        page.wait_for_function('context.sessionId === "edit-a" && !loadingSession')
        page.locator('.msg-user').hover()
        page.locator('.message-edit').click()
        page.locator('.message-editor textarea').fill('Revised A')
        page.evaluate('window.holdSend="edit-a"')
        page.locator('.message-editor button.primary').click()
        page.wait_for_function('typeof releaseSend === "function"')
        expect(page.locator('#send')).to_be_enabled()
        page.locator('[data-sid="idle-b"]').click()
        page.wait_for_function('context.sessionId === "idle-b" && !loadingSession')
        page.locator('#input').fill('Unsent B')
        if finish == 'cancel':
            page.locator('[data-sid="edit-a"]').click()
            page.wait_for_function('context.sessionId === "edit-a" && !loadingSession')
            expect(page.locator('#send')).to_be_enabled()
            page.locator('#send').click()
            expect(page.locator('.message-editor textarea')).to_have_value('Revised A')
            expect(page.locator('.message-edit-status')).to_contain_text('Fixture compaction canceled')
            assert page.evaluate('actions.find(entry=>entry.action==="cancel").payload') == {'sessionId':'edit-a'}
        else:
            page.evaluate('releaseSend(true)')
            page.wait_for_function('pendingConversationSends.size === 0')
            expect(page.locator('#input')).to_have_value('Unsent B')
            expect(page.locator('#chat')).not_to_contain_text('Revised A')
            page.locator('[data-sid="edit-a"]').click()
            expect(page.locator('#chat')).to_contain_text('Streaming Revised A')
        page.close()
    for engine in ['claude','codex','dsh','kimi','antigravity']:
        page = browser.new_page(viewport={'width':1200,'height':820})
        page.on('pageerror',lambda error:errors.append(str(error)))
        page.add_init_script(concurrent_bridge)
        page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+f'?harness={engine}',wait_until='networkidle')
        page.wait_for_function('uiReady')
        page.locator('#input').fill('Active task'); page.locator('#send').click()
        page.wait_for_function('running && !sending')
        run_id = page.evaluate('currentRunId')
        page.locator('#input').fill('Focus on tests now')
        page.evaluate('addAttachments(["D:/Fixture/steer.csv"])')
        page.locator('#send').click()
        page.wait_for_function('!sending')
        assert page.evaluate('currentRunId') == run_id
        assert page.evaluate('running') is True
        assert page.evaluate('actions.filter(action=>action.action==="send").length') == 1
        assert page.evaluate('actions.filter(action=>action.action==="cancel").length') == 0
        expect(page.locator('#messageQueue')).to_be_visible()
        for selector, label in [('.queue-edit', 'Return to editor'), ('.queue-steer', 'Send instruction now')]:
            button = page.locator(selector).first
            expect(button).to_have_text('')
            expect(button).to_have_attribute('title', label)
            expect(button).to_have_attribute('aria-label', label)
            expect(button.locator('svg')).to_have_attribute('aria-hidden', 'true')
            expect(button.locator('svg')).to_have_attribute('focusable', 'false')
        expect(page.locator('#input')).to_have_value('')
        expect(page.locator('.msg-user')).to_have_count(1)
        assert page.evaluate('actions.filter(action=>action.action==="steer").length') == 0
        page.locator('#input').fill('Send this one first'); page.locator('#input').press('Enter')
        expect(page.locator('.queue-text')).to_have_text(['Focus on tests now[Attachment #1]', 'Send this one first'])
        page.locator('#input').fill('Keep composer draft')
        page.locator('.queue-steer').last.click()
        page.wait_for_function('!sending')
        expect(page.locator('#input')).to_have_value('Keep composer draft')
        if engine == 'codex':
            expect(page.locator('.queue-text')).to_have_text(['Focus on tests now[Attachment #1]'])
            expect(page.locator('.msg-user')).to_have_count(2)
            expect(page.locator('.msg-user').last).to_contain_text('Send this one first')
            page.locator('.queue-steer').click()
            page.wait_for_function('!sending')
            expect(page.locator('#messageQueue')).to_be_hidden()
            expect(page.locator('.msg-user').last).to_contain_text('Focus on tests now')
            assert page.evaluate('actions.filter(action=>action.action==="steer").at(-1).payload.attachments[0].path') == 'D:/Fixture/steer.csv'
            page.evaluate('window.failSteer=true')
            page.locator('#input').fill('Keep rejected instruction'); page.locator('#input').press('Enter')
            page.locator('.queue-steer').click()
            page.wait_for_function('!sending')
            expect(page.locator('.queue-text')).to_have_text(['Keep rejected instruction'])
            expect(page.locator('#input')).to_have_value('')
            expect(page.locator('.msg-user')).to_have_count(3)
            page.screenshot(path=str(preview/'queue-immediate-instruction.png'),animations='disabled')
        else:
            expect(page.locator('.queue-text')).to_have_text(['Focus on tests now[Attachment #1]', 'Send this one first'])
            assert page.evaluate('messageQueue[0].attachments.length') == 1
            expect(page.locator('.msg-user')).to_have_count(1)
        page.close()
    for engine in ['claude','codex','dsh','kimi','antigravity']:
        page = browser.new_page(viewport={'width':1200,'height':820})
        page.on('pageerror',lambda error:errors.append(str(error)))
        page.add_init_script(concurrent_bridge)
        page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+f'?harness={engine}',wait_until='networkidle')
        page.wait_for_function('uiReady')
        page.locator('#input').fill('Queue leader'); page.locator('#send').click()
        page.wait_for_function('running && !sending')
        page.locator('#input').fill('Queued first')
        page.evaluate('addAttachments(["D:/Fixture/queued.csv"])')
        page.locator('#inputCard .attachment-editor').press('Enter')
        page.locator('#input').fill('Queued second'); page.locator('#send').click()
        page.locator('#input').fill('Keep this unsent draft')
        queue_session = page.evaluate('context.sessionId')
        page.locator('#newSessionBtn').click()
        page.wait_for_function('!loadingSession && context.sessionId === null')
        expect(page.locator('#messageQueue')).to_be_hidden()
        page.locator('#input').fill('Other queue leader'); page.locator('#send').click()
        page.wait_for_function('running && !sending')
        other_queue_session = page.evaluate('context.sessionId')
        page.locator('#input').fill('Other queued message'); page.locator('#input').press('Enter')
        page.evaluate('(id) => openHistorySession(id)', queue_session)
        expect(page.locator('.queue-text')).to_have_text(['Queued first[Attachment #1]', 'Queued second'])
        page.locator('.queue-edit').first.click()
        expect(page.locator('#input')).to_have_value('Keep this unsent draft\n\nQueued first[Attachment #1]')
        assert page.evaluate('attachments.map(file => file.name).includes("queued.csv")')
        expect(page.locator('.queue-text')).to_have_text(['Queued second'])
        page.evaluate('(id) => openHistorySession(id)', other_queue_session)
        page.evaluate('(id) => openHistorySession(id)', queue_session)
        expect(page.locator('#input')).to_have_value('Keep this unsent draft\n\nQueued first[Attachment #1]')
        assert page.evaluate('attachments.map(file => file.name).includes("queued.csv")')
        page.evaluate('''() => { input.value = 'Queued first[Attachment #1]'; composerEditor.sync(true); }''')
        page.locator('#inputCard .attachment-editor').press('Alt+Enter')
        expect(page.locator('.queue-text')).to_have_text(['Queued second', 'Queued first[Attachment #1]'])
        page.locator('.queue-edit').first.click()
        expect(page.locator('#input')).to_have_value('Queued second')
        page.locator('#input').press('Alt+Enter')
        page.locator('#input').fill('Keep this unsent draft')
        expect(page.locator('.queue-text')).to_have_text(['Queued first[Attachment #1]', 'Queued second'])
        expect(page.locator('#input')).to_have_value('Keep this unsent draft')
        assert page.evaluate('messageQueue[0].attachments[0].path') == 'D:/Fixture/queued.csv'
        page.evaluate('(id) => openHistorySession(id)', other_queue_session)
        expect(page.locator('.queue-text')).to_have_text(['Other queued message'])
        page.locator('.queue-remove').click()
        page.evaluate('(id) => openHistorySession(id)', queue_session)
        expect(page.locator('.queue-text')).to_have_text(['Queued first[Attachment #1]', 'Queued second'])
        page.evaluate('''() => {
          window.finishQueuedTurn = () => pushEvent({type:'result',subtype:'success',session_id:context.sessionId,
            engine:document.body.dataset.harness,runId:currentRunId,result:'Queue turn completed'});
          receiveGoal({sessionId:context.sessionId,goal:{id:'queue-goal',sessionId:context.sessionId,
            objective:'Finish the current goal',phase:'active',armed:true,elapsedMs:0,activeSince:Date.now()}});
          finishQueuedTurn();
        }''')
        expect(page.locator('.queue-text')).to_have_text(['Queued first[Attachment #1]','Queued second'])
        assert page.evaluate('actions.filter(action=>action.action==="send").length') == 2
        page.evaluate('receiveGoal({sessionId:context.sessionId,goal:{id:"queue-goal",sessionId:context.sessionId,objective:"Done",phase:"complete",armed:false}})')
        page.wait_for_function('running && !sending && !drainingQueue')
        expect(page.locator('.queue-text')).to_have_text(['Queued second'])
        payload = page.evaluate('actions.filter(action=>action.action==="send").at(-1).payload')
        assert payload['displayText'] == 'Queued first[Attachment #1]'
        assert payload['attachments'][0]['path'] == 'D:/Fixture/queued.csv'
        expect(page.locator('#input')).to_have_value('Keep this unsent draft')
        page.evaluate('finishQueuedTurn()')
        page.wait_for_function('running && !sending && !drainingQueue')
        expect(page.locator('#messageQueue')).to_be_hidden()
        assert page.evaluate('actions.filter(action=>action.action==="send").at(-1).payload.displayText') == 'Queued second'
        page.locator('#input').fill('Retain after failure'); page.locator('#input').press('Alt+Enter')
        page.locator('#input').fill('Another unsent draft')
        page.evaluate('window.failQueuedSend=true;finishQueuedTurn()')
        page.wait_for_function('!running && !sending && !drainingQueue')
        expect(page.locator('.queue-text')).to_have_text(['Retain after failure'])
        expect(page.locator('#chat')).to_contain_text('Fixture queued send rejected')
        expect(page.locator('#input')).to_have_value('Another unsent draft')
        assert page.evaluate('actions.filter(action=>action.action==="send").length') == 5
        page.close()
    for engine in ['claude','codex','dsh','kimi','antigravity']:
        page = browser.new_page(viewport={'width':1200,'height':820})
        page.on('pageerror',lambda e:errors.append(str(e)))
        page.add_init_script(concurrent_bridge)
        page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+f'?harness={engine}',wait_until='networkidle')
        page.wait_for_function('uiReady')
        page.locator('#input').fill('Task A'); page.locator('#send').click()
        page.wait_for_function('running && !sending')
        a = page.evaluate('context.sessionId'); arun = page.evaluate('currentRunId')
        expect(page.locator('#chat')).to_contain_text('Streaming Task A')
        expect(page.locator('#newSessionBtn')).to_be_enabled()
        expect(page.locator('#engineSwitch')).to_be_disabled()
        page.evaluate('navigateHarness("kimi")')
        assert page.evaluate('actions.filter(a=>a.action==="switch").length') == 0
        page.locator('#input').fill('Draft for A')
        page.locator('#newSessionBtn').click()
        page.wait_for_function('context.sessionId===null && !running')
        expect(page.locator('#engineSwitch')).to_be_enabled()
        page.locator('#input').fill('Task B')
        page.evaluate('addAttachments(["D:/Fixture/data.csv"])')
        page.locator('#send').click()
        page.wait_for_function('running && !sending')
        b = page.evaluate('context.sessionId')
        page.evaluate('(a)=>pushEvent({type:"gui:permission",session_id:a.id,runId:a.runId,engine:document.body.dataset.harness,requestId:"approval-1",toolName:"Shell",input:{command:"echo Task A"}})', {'id':a,'runId':arun})
        expect(page.locator('#permMask')).not_to_have_class('perm-mask visible')
        expect(page.locator(f'[data-sid="{a}"]')).to_contain_text('Needs approval')
        expect(page.locator('#chat')).not_to_contain_text('Streaming Task A')
        page.locator(f'[data-sid="{a}"]').click()
        expect(page.locator('#chat')).to_contain_text('Streaming Task A')
        expect(page.locator('#permMask')).to_have_class('perm-mask visible')
        expect(page.locator('#input')).to_have_value('Draft for A')
        page.locator('#permLater').click()
        page.locator(f'[data-sid="{b}"]').click()
        expect(page.locator('#chat')).to_contain_text('Streaming Task B')
        expect(page.locator('#input')).to_have_value('')
        page.locator('#send').click()
        page.wait_for_function('!running')
        assert page.evaluate('actions.filter(a=>a.action==="cancel").map(a=>a.payload.sessionId)') == [b]
        expect(page.locator('#engineSwitch')).to_be_enabled()
        # Stop -> edit, copy context without losing edits, explicitly cancel, and
        # resend while A is still working and the composer draft is untouched.
        page.locator('#input').fill('Unsent next message')
        page.mouse.move(2,2)
        user=page.locator('.msg-user').last
        expect(user.locator('.message-actions')).to_have_css('opacity','1')
        user.hover()
        expect(user.locator('.message-edit')).to_be_visible()
        user.locator('.message-edit').click()
        editor=page.locator('.message-editor textarea')
        expect(editor).to_have_value('Task B[Attachment #1]')
        page.evaluate("""() => { const field = document.querySelector('.message-editor textarea'); field.value = 'Keep this edit while copying context[Attachment #1]'; field.dispatchEvent(new Event('input', { bubbles: true })); }""")
        page.locator('#modelPill').click()
        expect(editor).to_have_value('Keep this edit while copying context[Attachment #1]')
        expect(page.locator('.dsh-pop')).to_be_visible()
        page.keyboard.press('Escape')
        page.locator('#selPermission').click()
        expect(editor).to_have_value('Keep this edit while copying context[Attachment #1]')
        page.keyboard.press('Escape')
        page.locator('#input').click()
        expect(editor).to_have_value('Keep this edit while copying context[Attachment #1]')
        page.locator('.turn').last.hover()
        page.locator('.turn .message-copy').last.click()
        expect(editor).to_have_value('Keep this edit while copying context[Attachment #1]')
        page.locator(f'[data-sid="{b}"]').click()
        expect(editor).to_have_value('Keep this edit while copying context[Attachment #1]')
        # Headless Chromium keeps pages focused, so simulate leaving the app.
        page.locator('.message-editor .attachment-editor').focus()
        page.evaluate("document.activeElement.blur(); window.dispatchEvent(new Event('blur'))")
        expect(editor).to_have_value('Keep this edit while copying context[Attachment #1]')
        page.locator(f'[data-sid="{a}"]').click()
        page.wait_for_function('(id)=>context.sessionId===id && !loadingSession',arg=a)
        expect(page.locator('.message-editor')).to_have_count(0)
        # Return through navigation while A's permission dialog is open.
        page.evaluate('(id)=>openHistorySession(id)',b)
        page.wait_for_function('(id)=>context.sessionId===id && !loadingSession',arg=b)
        user.hover(); user.locator('.message-edit').click()
        editor=page.locator('.message-editor textarea')
        expect(editor).to_have_value('Task B[Attachment #1]')
        page.locator('.message-editor .attachment-editor').press('Escape')
        expect(page.locator('.message-editor')).to_have_count(0)
        user.hover(); user.locator('.message-edit').click()
        page.evaluate("""() => { const field = document.querySelector('.message-editor textarea'); field.value = 'Canceled edit[Attachment #1]'; field.dispatchEvent(new Event('input', { bubbles: true })); }""")
        page.get_by_role('button',name='Cancel',exact=True).filter(visible=True).click()
        expect(user.locator('.bubble')).to_contain_text('Task B')
        user.hover(); user.locator('.message-edit').focus(); user.locator('.message-edit').press('Enter')
        page.evaluate("""() => { const field = document.querySelector('.message-editor textarea'); field.value = 'Corrected task B[Attachment #1]'; field.dispatchEvent(new Event('input', { bubbles: true })); }""")
        page.evaluate('window.holdSend=context.sessionId')
        page.evaluate('window.failEdit=true')
        page.locator('.message-editor button.primary').click()
        # The resent message, not the editor, owns the transcript while the
        # request is still being accepted. Its own stop action keeps working
        # even though the composer holds an unrelated draft.
        expect(page.locator('.message-editor')).to_be_hidden()
        expect(page.locator('.msg-user .bubble')).to_contain_text('Corrected task B')
        expect(page.locator('#chat')).not_to_contain_text('Stopped Task B', use_inner_text=True)
        expect(page.locator('.pending-send')).to_contain_text('Restarting this turn')
        pending_stop=page.locator('.pending-send button')
        expect(pending_stop).to_have_text('Stop resending')
        expect(pending_stop).to_be_visible()
        expect(page.locator('#send')).to_have_attribute('data-action','queue')
        page.locator('#input').fill('')
        expect(page.locator('#send')).to_have_attribute('data-action','stop')
        expect(pending_stop).to_be_hidden()
        page.locator('#input').fill('Unsent next message')
        expect(page.locator('#send')).to_have_attribute('data-action','queue')
        expect(pending_stop).to_be_visible()
        page.screenshot(path=str(preview/f'edit-pending-send-{engine}.png'),animations='disabled')
        pending_stop.click()
        expect(page.locator('.message-editor')).to_be_visible()
        expect(editor).to_have_value('Corrected task B[Attachment #1]')
        expect(page.locator('.message-edit-status[role="alert"]')).to_contain_text('Fixture compaction canceled')
        expect(page.locator('#chat')).to_contain_text('Stopped Task B')
        expect(page.locator('#statusLine')).to_contain_text('Fixture compaction canceled')
        page.evaluate('window.failEdit=false;window.holdEdit=true')
        page.screenshot(path=str(preview/f'edit-message-{engine}.png'),animations='disabled')
        page.locator('.message-editor button.primary').click()
        expect(page.locator('.message-editor')).to_be_hidden()
        expect(page.locator('.msg-user .bubble')).to_contain_text('Corrected task B')
        expect(page.locator('#chat')).not_to_contain_text('Streaming Task B', use_inner_text=True)
        assert page.evaluate('actions.filter(a=>a.action==="send" && a.payload.editSeq).length')==2
        page.evaluate('window.releaseEdit()')
        page.wait_for_function('running && !sending')
        expect(page.locator('.msg-user')).to_have_count(1)
        expect(page.locator('.msg-user .bubble')).to_contain_text('Corrected task B')
        expect(page.locator('.message-edit')).to_be_hidden()
        expect(page.locator('#chat')).not_to_contain_text('Stopped Task B')
        assert page.evaluate('(id)=>sessionFixtures.get(id).activity',a)=='permission'
        assert page.evaluate('actions.filter(a=>a.action==="send").at(-1).payload.editSeq')>0
        assert page.evaluate('actions.filter(a=>a.action==="send").at(-1).payload.attachments[0].path')=='D:/Fixture/data.csv'
        expect(page.locator('#input')).to_have_value('Unsent next message')
        page.evaluate("chat.insertAdjacentHTML('beforeend','<div style=\"height:1200px\"></div>');chatScroll.scrollTop=0")
        page.locator('#input').press('Alt+Enter')
        expect(page.locator('#messageQueue')).to_be_visible()
        expect(page.locator('.queue-text')).to_have_text('Unsent next message')
        page.wait_for_function('chatScroll.scrollTop + chatScroll.clientHeight >= chatScroll.scrollHeight - 2')
        page.evaluate("chat.insertAdjacentHTML('beforeend','<div style=\"height:900px\">Late agent output</div>');maybeScroll(false)")
        page.wait_for_function('chatScroll.scrollTop + chatScroll.clientHeight >= chatScroll.scrollHeight - 2')
        # Stop needs an empty composer; this branch removes its queued draft first.
        page.locator('.queue-remove').click()
        page.locator('#send').click()
        page.wait_for_function('!running')
        page.locator(f'[data-sid="{a}"]').click()
        expect(page.locator('#permMask')).to_have_class('perm-mask visible')
        page.locator('#permAllow').click()
        page.wait_for_function('!permRequestId')
        answered = page.evaluate('actions.find(a=>a.action==="control-respond").payload')
        assert 'input' not in answered or answered['input'] is None, 'ordinary Allow must preserve native tool arguments'
        assert answered['sessionId'] == a and answered['runId'] == arun
        # Task questions open their own dialog even with full tool permissions.
        # Deferring never sends an answer; choices survive closing/navigation.
        page.evaluate('currentPermission="full"')
        question_event = {'type':'gui:permission','session_id':a,'runId':arun,'engine':engine,'requestId':'question-1','toolName':'AskUserQuestion','permissionMode':'bypassPermissions','questions':[
            {'id':'scope','question':'Which files should be included?','options':[{'label':'Main workflow','description':'Only maintained experiment code'},{'label':'All files','description':'Include older exploration'}],'multiSelect':False},
            {'id':'outputs','question':'Which outputs should be generated?','options':[{'label':'CSV'},{'label':'JSON'}],'multiSelect':True}]}
        page.evaluate('(event)=>pushEvent(event)',question_event)
        card=page.locator('#questionDialog .question-card')
        expect(card).to_be_visible()
        expect(page.get_by_role('dialog',name='Your input is needed')).to_be_visible()
        expect(page.locator('#questionTitle')).to_be_focused()
        expect(page.locator('#permMask')).not_to_have_class('perm-mask visible')
        expect(page.locator(f'[data-sid="{a}"]')).to_contain_text('Needs input')
        expect(card.locator('input:checked')).to_have_count(0)
        before=page.evaluate('actions.filter(a=>a.action==="control-respond").length')
        page.evaluate('(event)=>receiveEvent(event)',question_event)
        expect(page.locator('.question-pending')).to_have_count(1)
        assert page.evaluate('permissionQueue.length')==1
        card.get_by_role('button',name='Submit answers').click()
        expect(card.locator('[role="alert"]')).to_contain_text('Answer each question')
        assert page.evaluate('actions.filter(a=>a.action==="control-respond").length')==before
        card.get_by_role('radio',name='Main workflow').check()
        card.get_by_role('checkbox',name='CSV',exact=True).check()
        card.get_by_role('checkbox',name='JSON',exact=True).check()
        card.locator('.question-custom textarea').nth(1).fill('Markdown report')
        card.get_by_role('button',name='Answer later').click()
        expect(page.locator('#questionDialog')).not_to_be_visible()
        expect(page.get_by_role('button',name='Answer questions')).to_be_focused()
        assert page.evaluate('actions.filter(a=>a.action==="control-respond").length')==before
        assert page.evaluate('(id)=>sessionFixtures.get(id).activity',a)=='question'
        page.get_by_role('button',name='Answer questions').click()
        expect(card.get_by_role('checkbox',name='JSON',exact=True)).to_be_checked()
        page.keyboard.press('Escape')
        expect(page.locator('#questionDialog')).not_to_be_visible()
        assert page.evaluate('actions.filter(a=>a.action==="control-respond").length')==before
        page.locator(f'[data-sid="{b}"]').click(); page.wait_for_function('!loadingSession')
        expect(page.locator('#questionDialog .question-card')).to_have_count(0)
        page.locator(f'[data-sid="{a}"]').click(); page.wait_for_function('!loadingSession')
        card=page.locator('#questionDialog .question-card')
        expect(page.locator('#questionDialog')).to_be_visible()
        expect(card.get_by_role('radio',name='Main workflow')).to_be_checked()
        expect(card.get_by_role('checkbox',name='CSV',exact=True)).to_be_checked()
        expect(card.locator('.question-custom textarea').nth(1)).to_have_value('Markdown report')
        page.evaluate('(a)=>pushEvent({type:"assistant",session_id:a.id,runId:a.runId,engine:document.body.dataset.harness,message:{content:[{type:"text",text:"Please choose the scope."}]}})',{'id':a,'runId':arun})
        expect(card.get_by_role('radio',name='Main workflow')).to_be_checked()
        page.evaluate('window.failAnswer=true')
        card.get_by_role('button',name='Submit answers').click()
        expect(card.locator('[role="alert"]')).to_contain_text('Fixture answer rejected')
        expect(card.locator('.question-custom textarea').nth(1)).to_have_value('Markdown report')
        page.evaluate('window.failAnswer=false; window.holdAnswer=true')
        card.get_by_role('button',name='Submit answers').click()
        expect(card.get_by_role('button',name='Submit answers')).to_be_disabled()
        page.evaluate('window.releaseAnswer()')
        card=page.locator('#chat .question-card').last
        expect(card.locator('.question-status')).to_have_text('Answers sent')
        expect(page.locator('#questionDialog')).not_to_be_visible()
        expect(page.locator('.question-pending')).to_have_count(0)
        assert page.evaluate('(id)=>sessionFixtures.get(id).activity',a)=='running'
        # Submitted cards collapse to an answer summary; options fold away.
        expect(card.locator('.question-answers')).to_contain_text('Main workflow')
        expect(card.locator('.question-answers')).to_contain_text('Markdown report')
        expect(card.locator('.question-review fieldset').first).not_to_be_visible()
        sent=page.evaluate('actions.filter(a=>a.action==="control-respond").at(-1).payload')
        assert sent['sessionId']==a and sent['runId']==arun and sent['allow']
        assert sent['input']=={'scope':'Main workflow','outputs':['CSV','JSON','Markdown report']}
        assert page.evaluate('actions.filter(a=>a.action==="control-respond").length')==before+2
        page.evaluate('window.holdAnswer=false')
        page.evaluate('(event)=>pushEvent(event)',{**question_event,'requestId':'question-2'})
        card=page.locator('#questionDialog .question-card')
        card.get_by_role('radio',name='All files').check()
        card.get_by_role('button',name='Skip questions').click()
        card=page.locator('#chat .question-card').last
        expect(card.locator('.question-status')).to_have_text('Questions skipped')
        expect(card.locator('.question-answers')).not_to_contain_text('All files')
        skipped=page.evaluate('actions.filter(a=>a.action==="control-respond").at(-1).payload')
        assert skipped['allow'] is False and 'no option has been confirmed' in skipped['message']
        page.evaluate('(event)=>pushEvent(event)',{**question_event,'requestId':'question-3'})
        page.screenshot(path=str(preview/f'question-card-{engine}.png'),animations='disabled')
        page.screenshot(path=str(preview/f'concurrent-{engine}.png'),animations='disabled')
        page.get_by_role('button',name='Answer later').click()
        page.evaluate('receiveGoal({sessionId:"background-goal",goal:{sessionId:"background-goal",phase:"active",armed:true,objective:"Background goal"}})')
        expect(page.locator('#goalChipRow')).to_be_hidden()
        page.locator(f'[data-sid="{b}"]').click()
        page.wait_for_function('!loadingSession')
        page.evaluate('(id)=>{window.finishOnLoad=id;window.finishEngine="claude";}',a)
        page.locator(f'[data-sid="{a}"]').click()
        page.wait_for_function('!loadingSession && !running')
        expect(page.locator('#engineSwitch')).to_be_enabled()
        expect(page.locator('#chat')).to_contain_text('Finished during navigation')
        # The restored turn is labeled by the harness that produced it, not this page's.
        expect(page.locator('.turn-meta').last).to_contain_text('Claude')
        page.evaluate('(id)=>{ const s=sessionFixtures.get(id);s.currentEngine=document.body.dataset.harness==="kimi"?"codex":"kimi";s.activity="running"; }',b)
        page.locator(f'[data-sid="{b}"]').click()
        page.wait_for_function('actions.some(a=>a.action==="switch" && a.payload.navigate)')
        assert page.evaluate('actions.filter(a=>a.action==="cancel").length') == 3
        page.close()
    # Question lifecycle in every tool-permission tier. Queued questions,
    # late replies and background requests must never answer another run.
    for mode, language, theme, width, height in [
        ('ask','en','light',1100,780), ('auto','en','dark',900,620), ('full','zh-CN','dark',480,600),
    ]:
        page = browser.new_page(viewport={'width':width,'height':height}, color_scheme=theme)
        page.on('pageerror',lambda e:errors.append(str(e)))
        page.add_init_script(concurrent_bridge)
        page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex',wait_until='networkidle')
        page.wait_for_function('uiReady')
        page.locator('#input').fill('Question lifecycle'); page.locator('#send').click()
        page.wait_for_function('running && !sending')
        a=page.evaluate('context.sessionId'); run=page.evaluate('currentRunId')
        page.evaluate('([mode,language])=>{currentPermission=mode;CamelliaI18n.setLanguage(language);}',[mode,language])
        first={'type':'gui:permission','session_id':a,'runId':run,'engine':'codex','requestId':'first','questions':[
            {'id':'formats','header':'输出格式' if language=='zh-CN' else 'Output format','question':'选择本次任务的输出格式' if language=='zh-CN' else 'Which output formats should this task produce?',
             'options':[{'label':'CSV','description':'用于检查和对比的表格' if language=='zh-CN' else 'Tables for checking and comparing results'},
                        {'label':'A, B','description':'保留选项中的标点' if language=='zh-CN' else 'Keep punctuation inside this option'}], 'multiSelect':True}]}
        second={**first,'requestId':'second','questions':[{'id':'secret','question':'Private response?','isSecret':True}]}
        page.evaluate('(event)=>receiveEvent(event)',{**first,'runId':run+100})
        expect(page.locator('#questionDialog')).not_to_be_visible()
        assert page.evaluate('actions.filter(a=>a.action==="control-respond").length')==0
        page.evaluate('(event)=>pushEvent(event)',first)
        page.evaluate('(event)=>pushEvent(event)',second)
        dialog=page.locator('#questionDialog')
        expect(dialog).to_be_visible()
        if mode=='full':
            page.evaluate('(event)=>pushEvent(event)',{**first,'requestId':'tool','questions':[], 'toolName':'Shell','input':{'command':'fixture'}})
            page.wait_for_function('actions.some(a=>a.action==="control-respond" && a.payload.requestId==="tool")')
            assert page.evaluate('actions.filter(a=>a.action==="control-respond").at(-1).payload.allow') is True
            expect(dialog).to_be_visible()
        assert page.evaluate('permissionQueue.length')==2
        expect(dialog.locator('legend')).to_have_count(1)
        # The topic header and the owning conversation stay visible with the question.
        expect(dialog.locator('.question-tag')).to_have_text('输出格式' if language=='zh-CN' else 'Output format')
        expect(dialog.locator('.question-context')).to_contain_text('Question lifecycle')
        expect(dialog.locator('input:checked')).to_have_count(0)
        dialog.get_by_role('checkbox',name='CSV',exact=False).check()
        dialog.get_by_role('checkbox',name='A, B',exact=False).check()
        answer_field=dialog.locator('.question-custom textarea')
        single_line_height=answer_field.bounding_box()['height']
        answer_field.fill('Markdown\nwith a second line\nand a third line')
        expect(answer_field).to_have_value('Markdown\nwith a second line\nand a third line')
        assert answer_field.bounding_box()['height'] > single_line_height
        answer_field.fill('Markdown')
        page.evaluate('setRunStatus("Running another tool…")')
        expect(page.locator('.run-text').last).to_have_text('等待你的回答' if language=='zh-CN' else 'Waiting for your answer')
        # The dialog and its actions remain inside a short/narrow viewport.
        box=dialog.bounding_box(); actions_box=dialog.locator('.question-actions').bounding_box()
        assert box['x']>=0 and box['y']>=0 and box['x']+box['width']<=width+1 and box['y']+box['height']<=height+1
        assert actions_box['y']+actions_box['height']<=height
        assert dialog.evaluate('(el)=>el.scrollWidth<=el.clientWidth+1')
        page.screenshot(path=str(preview/f'question-dialog-{mode}-{language}.png'),animations='disabled')
        dialog.locator('button[type="submit"]').click()
        expect(dialog.locator('legend')).to_have_text('Private response?')
        sent=page.evaluate('actions.filter(a=>a.action==="control-respond").at(-1).payload')
        assert sent['requestId']=='first' and sent['input']=={'formats':['CSV','A, B','Markdown']}
        assert page.evaluate('permissionQueue.length')==1
        # Secret answers never enter drafts and are cleared on navigation.
        dialog.locator('input[type="password"]').fill('private-fixture-value')
        assert 'private-fixture-value' not in page.evaluate('JSON.stringify([...questionDrafts])')
        page.keyboard.press('Escape')
        if not page.locator('#newSessionBtn').is_visible():
            page.locator('.workbench-sidebar-toggle').first.click()
        page.locator('#newSessionBtn').click()
        page.wait_for_function('context.sessionId===null && !running')
        page.locator('#input').fill('Independent task'); page.locator('#send').click()
        page.wait_for_function('running && !sending')
        b=page.evaluate('context.sessionId'); brun=page.evaluate('currentRunId')
        third={**first,'requestId':'third','questions':[{'id':'name','question':'Project name?'}]}
        page.evaluate('(event)=>pushEvent(event)',third)
        expect(dialog).not_to_be_visible()
        page.evaluate('(id)=>openHistorySession(id)',a)
        page.wait_for_function('!loadingSession')
        expect(dialog).to_be_visible()
        expect(dialog.locator('input[type="password"]')).to_have_value('')
        dialog.locator('input[type="password"]').fill('private-fixture-value')
        dialog.locator('button[type="submit"]').click()
        expect(dialog.locator('legend')).to_have_text('Project name?')
        expect(page.locator('.question-answers').last).to_contain_text('••••••')
        assert page.locator('#chat input[type="password"]').input_value()==''
        # A reply still in flight cannot consume a question in another session.
        dialog.locator('.question-custom textarea').fill('Submitted in A')
        page.evaluate('window.holdAnswer=true')
        dialog.locator('button[type="submit"]').click()
        expect(dialog.locator('button[type="submit"]')).to_be_disabled()
        page.keyboard.press('Escape')
        page.evaluate('(id)=>openHistorySession(id)',b)
        page.wait_for_function('!loadingSession')
        page.evaluate('(event)=>pushEvent(event)',{**third,'session_id':b,'runId':brun})
        expect(dialog.locator('legend')).to_have_text('Project name?')
        dialog.locator('.question-custom textarea').fill('Unsubmitted in B')
        page.evaluate('window.releaseAnswer();window.holdAnswer=false')
        expect(dialog.locator('.question-custom textarea')).to_have_value('Unsubmitted in B')
        expect(dialog.locator('button[type="submit"]')).to_be_enabled()
        assert page.evaluate('permRequestId')=='third'
        assert page.evaluate('(id)=>sessionFixtures.get(id).activity',b)=='question'
        # A question may be the only content before the user steers the run.
        page.evaluate('turnEl.querySelector(".turn-body").replaceChildren()')
        page.evaluate('(event)=>receiveEvent(event)',{'type':'conversation:steered','session_id':b,'runId':brun,'engine':'codex','userSeq':3,'prompt':'Keep the original scope'})
        assert page.evaluate('pendingQuestion.slot.isConnected')
        expect(page.locator('.question-pending')).to_have_count(1)
        # Stopping this turn closes its dialog without confirming draft choices.
        page.evaluate('(event)=>pushEvent(event)',{'type':'result','subtype':'stopped','session_id':b,'runId':brun,'engine':'codex','result':'Stopped'})
        expect(dialog).not_to_be_visible()
        expect(page.locator('.question-pending')).to_have_count(0)
        expect(page.locator('.question-answers').last).not_to_contain_text('Unsubmitted in B')
        assert page.evaluate('pendingQuestion===null && permissionQueue.length===0')
        # Reopening A after the acknowledged reply never resurrects its dialog.
        page.evaluate('(id)=>openHistorySession(id)',a)
        page.wait_for_function('!loadingSession')
        expect(dialog).not_to_be_visible()
        assert page.evaluate('pendingQuestion===null')
        page.close()
    # A subscription composer also offers shared API routes as a model group.
    subscription_bridge = r"""(() => {
      const settings = {model:'k3',permissionMode:'default',connection:'subscription'};
      window.actions = [];
      window.dshDesktop = {
        sharedConversations:true,
        onLanguageChanged:()=>()=>{}, onEngineSettingsChanged:()=>{}, onApiRouterState:()=>{}, onNetworkHealth:()=>{},
        onConversationEvent:()=>{},onConversationGoal:()=>{}, onConversationStatus:()=>{}, onHarnessNavigate:()=>{},
        apiRouterGetState:async()=>({enabled:true,models:['fixture-model','kimi-k2.5']}),
        kimiAccountState:async()=>({ok:true,account:{id:'acct'},models:[{id:'k3',name:'K3'},{id:'k2.8',name:'K2.8 Preview'}]}),
        workbenchSettings:async()=>({ok:true,conversations:{mode:'direct'}}),
        conversationSwitch:async()=>({ok:true}), openSettingsWindow:()=>{},
        previewFile:async()=>({ok:false,error:'fixture'}),openFileExternally:async()=>({ok:true}),
        conversationCommand:async ({action,payload})=>{
          window.actions.push({action,payload});
          if(action==='get-settings') return {...settings};
          if(action==='save-settings') { Object.assign(settings,payload); return {ok:true,settings:{...settings}}; }
          if(action==='list-sessions') return {ok:true,sessions:[],workspaces:[],pagination:{}};
          if(action==='get-live') return {ok:true,live:null};
          if(action==='goal-get') return {ok:true,goal:null};
          return {ok:true};
        },
      };
    })();"""
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(subscription_bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=kimi',wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('#modelPill').click()
    page.locator('.pop-row').first.click()
    menu = page.locator('.dsh-pop').last
    expect(menu.locator('.pop-group')).to_have_count(2)
    expect(menu).to_contain_text('Model · Kimi account')
    expect(menu).to_contain_text('Model · Shared API routes')
    expect(menu).to_contain_text('K2.8 Preview')
    menu.get_by_text('kimi-k2.5',exact=True).click()
    page.wait_for_function("actions.some(a=>a.action==='save-settings' && a.payload.connection==='api' && a.payload.model==='kimi-k2.5')")
    page.wait_for_function("document.querySelector('#modelPillName').textContent==='kimi-k2.5'")
    page.close()
    # Double-click selects the configured default, without paired-model state.
    swap_bridge = r"""(() => {
      let settings = {model:'model-a',permissionMode:'default',connection:'api'};
      try { const saved = JSON.parse(localStorage.getItem('swap-settings') || 'null'); if (saved) settings = saved; } catch {}
      window.actions = []; window.quickSwitchModels = {codex:'model-b'}; window.quickSwitchLevels = {codex:'high'};
      window.dshDesktop = {
        sharedConversations:true,
        onLanguageChanged:()=>()=>{}, onEngineSettingsChanged:()=>{}, onApiRouterState:()=>{}, onNetworkHealth:()=>{},
        onConversationEvent:()=>{},onConversationGoal:()=>{}, onConversationStatus:()=>{}, onHarnessNavigate:()=>{},
        apiRouterGetState:async()=>({enabled:true,models:['model-a','model-b','model-c'],modelThinking:{'model-b':{values:['high']}}}),
        workbenchSettings:async()=>({ok:true,conversations:{mode:'direct'},quickSwitchModels:window.quickSwitchModels,quickSwitchLevels:window.quickSwitchLevels}),
        conversationSwitch:async()=>({ok:true}), openSettingsWindow:()=>{},
        previewFile:async()=>({ok:false,error:'fixture'}),openFileExternally:async()=>({ok:true}),
        conversationCommand:async ({action,payload})=>{
          window.actions.push({action,payload});
          if(action==='get-settings') return {...settings};
          if(action==='save-settings') { Object.assign(settings,payload); localStorage.setItem('swap-settings',JSON.stringify(settings)); return {ok:true,settings:{...settings}}; }
          if(action==='list-sessions') return {ok:true,sessions:[],workspaces:[],pagination:{}};
          if(action==='get-live') return {ok:true,live:null};
          if(action==='goal-get') return {ok:true,goal:null};
          return {ok:true};
        },
      };
    })();"""
    # A fresh context keeps the swap memory (localStorage) isolated from the
    # earlier pages in this file, which share the default context.
    swap_context = browser.new_context(viewport={'width':1200,'height':820})
    page = swap_context.new_page()
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(swap_bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex',wait_until='networkidle')
    page.wait_for_function('uiReady')
    # A single click keeps the full menu (model list and reasoning levels).
    page.locator('#modelPill').click()
    expect(page.locator('.dsh-pop')).to_have_count(1)
    page.locator('.pop-row').first.click()
    # Left-click selects a model and closes the menu.
    models = page.locator('.dsh-pop').last.locator('.pop-opt')
    assert models.all_inner_texts() == ['model-a', 'model-b', 'model-c']
    models.get_by_text('model-c', exact=True).click()
    page.wait_for_function("document.querySelector('#modelPillName').textContent==='model-c'")
    assert page.evaluate('document.querySelectorAll(".dsh-pop").length') == 0, 'picking a model must close the menu'
    # Right-click has no app action or alternate marker.
    page.locator('#modelPill').click()
    page.locator('.pop-row').first.click()
    page.locator('.dsh-pop').last.locator('.pop-opt').get_by_text('model-b', exact=True).click(button='right')
    expect(page.locator('.pop-alt')).to_have_count(0)
    expect(page.locator('#modelPillName')).to_have_text('model-c')
    page.mouse.click(10, 10)
    page.locator('#modelPill').dblclick()
    expect(page.locator('#modelPillName')).to_have_text('model-b')
    # The paired reasoning level applies with the model.
    page.wait_for_function("document.querySelector('#modelPillLevel').textContent==='High'")
    expect(page.locator('.dsh-pop')).to_have_count(0)
    page.locator('#modelPill').dblclick()
    expect(page.locator('#modelPillName')).to_have_text('model-b')
    expect(page.locator('#modelPillLevel')).to_have_text('High')
    page.reload(wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('#modelPill').click()
    page.locator('.pop-row').first.click()
    page.locator('.dsh-pop').last.locator('.pop-opt').get_by_text('model-c', exact=True).click()
    page.locator('#modelPill').dblclick()
    expect(page.locator('#modelPillName')).to_have_text('model-b')
    # Read settings on every gesture so changes apply without reloading chat.
    page.evaluate("window.quickSwitchModels = {codex:'model-a'}")
    page.locator('#modelPill').dblclick()
    expect(page.locator('#modelPillName')).to_have_text('model-a')
    page.evaluate("window.quickSwitchModels = {codex:'missing-model'}")
    page.locator('#modelPill').dblclick()
    expect(page.locator('#statusLine')).to_contain_text('unavailable')
    expect(page.locator('#modelPillName')).to_have_text('model-a')
    # A level the chosen model does not offer is ignored, not applied.
    page.evaluate("window.quickSwitchModels = {codex:'model-c'}; window.quickSwitchLevels = {codex:'ultra'}")
    page.locator('#modelPill').dblclick()
    page.wait_for_function("document.querySelector('#modelPillName').textContent==='model-c'")
    assert not page.evaluate("window.actions.some(a => a.action==='save-settings' && a.payload.thinkingBudget==='ultra')"), \
        'an unsupported reasoning level must not be saved'
    # The stale quick-switch level is ignored, but the current level both
    # models offer still survives the switch instead of resetting to Default.
    assert page.evaluate("window.actions.filter(a => a.action==='save-settings').at(-1).payload.thinkingBudget==='high'"), \
        'a supported current reasoning level must be kept'
    page.evaluate("window.quickSwitchModels = {}")
    page.evaluate("window.quickSwitchLevels = {}")
    page.locator('#modelPill').dblclick()
    expect(page.locator('#statusLine')).to_contain_text('Settings')
    expect(page.locator('.dsh-pop')).to_have_count(0)
    page.close()
    # The model pill stays usable while a response runs: the running turn is
    # unaffected and the change is saved for the next message, including picks
    # across subscription and API groups. The harness stays locked.
    running_bridge = r"""(() => {
      let settings = {model:'gpt-account',permissionMode:'default',connection:'subscription'};
      window.actions = [];
      window.dshDesktop = {
        sharedConversations:true,
        onLanguageChanged:()=>()=>{}, onEngineSettingsChanged:()=>{}, onApiRouterState:()=>{}, onNetworkHealth:()=>{},
        onConversationEvent:()=>{},onConversationGoal:()=>{}, onConversationStatus:()=>{}, onHarnessNavigate:()=>{},
        apiRouterGetState:async()=>({enabled:true,models:['model-a','model-b','deepseek-flash']}),
        codexAccountState:async()=>({ok:true,account:{id:'acct'},models:[{id:'gpt-account',name:'GPT account'}]}),
        workbenchSettings:async()=>({ok:true,conversations:{mode:'direct'}}),
        conversationSwitch:async()=>({ok:true}), openSettingsWindow:()=>{},
        previewFile:async()=>({ok:false,error:'fixture'}),openFileExternally:async()=>({ok:true}),
        conversationCommand:async ({action,payload})=>{
          window.actions.push({action,payload});
          if(action==='get-settings') return {...settings};
          if(action==='save-settings') { Object.assign(settings,payload); return {ok:true,settings:{...settings}}; }
          if(action==='list-sessions') return {ok:true,sessions:[],workspaces:[],pagination:{}};
          if(action==='get-live') return {ok:true,live:null};
          if(action==='goal-get') return {ok:true,goal:null};
          if(action==='send') { window.running=true; window.receiveEvent?.({type:'conversation:activity',session_id:'running-fixture',activity:'running'}); return {ok:true,sessionId:'running-fixture',runId:1}; }
          if(action==='cancel') { window.running=false; window.receiveEvent?.({type:'conversation:activity',session_id:payload.sessionId,activity:null}); return {ok:true}; }
          return {ok:true};
        },
      };
    })();"""
    page = swap_context.new_page()
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(running_bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex',wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('#input').fill('Task while running'); page.locator('#send').click()
    page.wait_for_function('running || conversationActivity')
    expect(page.locator('#modelPill')).to_be_enabled()
    expect(page.locator('#engineSwitch')).to_be_disabled()
    # A model picked during the run is saved (not rejected) and the running turn
    # is left untouched; the selection applies to the next message.
    page.locator('#modelPill').click()
    page.locator('.pop-row').first.click()
    page.locator('.dsh-pop').last.locator('.pop-opt').get_by_text('deepseek-flash', exact=True).click()
    page.wait_for_function("actions.some(a=>a.action==='save-settings' && a.payload.model==='deepseek-flash' && a.payload.connection==='api' && a.payload.sessionId==='running-fixture')")
    page.wait_for_function("conversationBusy() && document.querySelector('#modelPillName').textContent==='deepseek-flash'")
    expect(page.locator('#statusLine')).to_contain_text('applies to the next message')
    # Both directions remain available while the original response runs.
    page.locator('#modelPill').click()
    page.locator('.pop-row').first.click()
    page.locator('.dsh-pop').last.locator('.pop-opt[data-connection="subscription"]').click()
    page.wait_for_function("actions.some(a=>a.action==='save-settings' && a.payload.model==='gpt-account' && a.payload.connection==='subscription')")
    page.wait_for_function("conversationBusy() && document.querySelector('#modelPillName').textContent==='GPT account'")
    assert not page.evaluate("actions.some(a=>a.action==='cancel')"), 'changing models must leave the running reply active'
    expect(page.locator('#engineSwitch')).to_be_disabled()
    expect(page.locator('#selPermission')).to_be_disabled()
    page.close()
    # A mismatched URL reopens the conversation in its saved harness, including
    # when the conversation is idle. No handoff is requested.
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=kimi&conversation=shared-fixture&fixtureHarness=claude',wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.wait_for_function('switches.some(entry => entry.navigate && entry.engine === "claude" && entry.sessionId === "shared-fixture")')
    expect(page.locator('#chat .switch-hint')).to_have_count(0)
    page.close()
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=claude&conversation=shared-fixture',wait_until='networkidle')
    page.wait_for_function('uiReady')
    expect(page.locator('#chat .turn-meta').first).to_contain_text('Claude')
    expect(page.locator('#chat .turn-meta img[src*="claude.svg"]')).to_have_count(1)
    expect(page.locator('#chat .switch-hint')).to_have_count(0)
    page.close()
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    mixed_fixture = {**fixture, 'messages': [
        {'role': 'assistant', 'engine': 'claude', 'text': 'Claude reply'},
        {'role': 'assistant', 'engine': 'codex', 'text': 'Codex reply'},
        {'role': 'assistant', 'engine': 'kimi', 'text': 'Kimi reply'},
        {'role': 'assistant', 'text': 'Legacy reply'},
    ]}
    mixed_bridge = bridge.replace(json.dumps(fixture), json.dumps(mixed_fixture))
    page.add_init_script(mixed_bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex&conversation=shared-fixture',wait_until='networkidle')
    page.wait_for_function('uiReady')
    labels = page.locator('#chat .turn-meta span')
    expect(labels).to_have_count(4)
    assert labels.all_text_contents() == ['Claude', 'Codex', 'Kimi', 'Assistant']
    page.close()
    # Archived conversations stay archived across reloads.
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(bridge.replace("if(action==='load-session') return","if(action==='archive-session'){localStorage.setItem('fixture-archived',payload.id);return {ok:true};} if(action==='load-session' && localStorage.getItem('fixture-archived')===payload) return {ok:false,error:'This conversation is archived'}; if(action==='load-session') return"))
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=claude&conversation=shared-fixture',wait_until='networkidle')
    page.wait_for_function('uiReady')
    expect(page.locator('#chat')).to_contain_text('Experiment review')
    page.evaluate("dshDesktop.conversationCommand({engine:'claude',action:'archive-session',payload:{id:'shared-fixture',archived:true}})")
    page.reload(wait_until='networkidle')
    page.wait_for_function('uiReady')
    expect(page.locator('#chat')).not_to_contain_text('Experiment review')
    assert page.evaluate('context.sessionId') is None
    page.close()
    # Slash commands: palette lists all, prefix filters, /goal reveals the goal input, /usage shows a card.
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=claude',wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('#input').fill('/')
    expect(page.locator('.slash-pop .slash-row')).to_have_count(7)
    expect(page.locator('.slash-pop')).to_contain_text('/find')
    expect(page.locator('.slash-pop')).to_contain_text('/attach')
    page.locator('#input').fill('/g')
    expect(page.locator('.slash-pop .slash-row')).to_have_count(1)
    expect(page.locator('.slash-pop')).to_contain_text('/goal')
    page.locator('#input').press('Enter')
    expect(page.locator('#goalChipRow')).to_be_visible()
    expect(page.locator('#input')).to_be_focused()
    page.locator('#goalToggle').click()
    expect(page.locator('#goalChipRow')).to_be_hidden()
    page.locator('#input').fill('/us')
    expect(page.locator('.slash-pop')).to_contain_text('/usage')
    page.locator('.slash-pop .slash-row').first.click()
    expect(page.locator('.usage-card')).to_contain_text('Local API usage')
    page.locator('#input').fill('/c')
    page.locator('#input').press('Enter')
    expect(page.locator('#statusLine')).to_contain_text('Start a conversation first')
    expect(page.locator('#input')).to_have_value('')
    page.close()
    # The ring needs a real context window. Unknown windows keep it hidden while
    # token totals remain available.
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(bridge.replace("onConversationEvent:()=>{},onConversationGoal:","onConversationEvent:fn=>window.receiveEvent=fn,onConversationGoal:"))
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=claude&conversation=shared-fixture',wait_until='networkidle')
    page.wait_for_function('uiReady')
    expect(page.locator('#ctxRing')).to_be_hidden()
    expect(page.locator('#usageDot')).to_have_count(0)
    page.evaluate("receiveEvent({type:'result',subtype:'success',session_id:'shared-fixture',engine:'claude',result:'done',usage:{input_tokens:100000,cache_read_input_tokens:5000,output_tokens:500}})")
    expect(page.locator('#composerTokens')).to_be_visible()
    assert page.locator('#composerTokensText').inner_text() == '106K tok · Cache hit 5%'
    expect(page.locator('#composerSpeed')).to_be_hidden()
    expect(page.locator('#ctxRing')).to_be_hidden()
    # The last API call's own usage wins over the turn's summed result usage.
    page.evaluate("receiveEvent({type:'conversation:started',session_id:'shared-fixture',engine:'claude',runId:41,prompt:'Continue'});receiveEvent({type:'assistant',session_id:'shared-fixture',engine:'claude',message:{role:'assistant',content:[{type:'text',text:'partial'}],usage:{input_tokens:40000,cache_read_input_tokens:5000,output_tokens:100}}})")
    expect(page.locator('#composerSpeed')).to_be_visible()
    expect(page.locator('#composerSpeedText')).to_have_text('Generating…')
    page.evaluate("receiveEvent({type:'result',subtype:'success',session_id:'shared-fixture',engine:'claude',result:'done',usage:{input_tokens:1300000,cache_read_input_tokens:0,output_tokens:500}})")
    expect(page.locator('#ctxRing')).to_be_hidden()
    page.close()
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    usage_bridge = bridge.replace("onConversationEvent:()=>{},onConversationGoal:", "onConversationEvent:fn=>window.receiveEvent=fn,onConversationGoal:")
    usage_bridge = usage_bridge.replace(
        'window.fixturePreferences =',
        "fixture.messages.at(-1).usage={input_tokens:1300000,output_tokens:500};fixture.messages.at(-1).lastCallUsage={input_tokens:40000,cache_read_input_tokens:5000,output_tokens:100,context_window:128000};fixture.messages.push({role:'assistant',engine:'claude',text:'Request failed before usage was reported'});window.fixturePreferences =")
    page.add_init_script(usage_bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex&conversation=shared-fixture',wait_until='networkidle')
    page.wait_for_function('uiReady')
    expect(page.locator('#ctxRing')).to_be_visible()
    expect(page.locator('#ctxRingLabel')).to_have_text('35%')
    assert page.locator('#ctxRing').get_attribute('data-tip') == '35% of context used'
    expect(page.locator('#usageDot')).to_have_count(0)
    page.evaluate("receiveEvent({type:'gui:usage',session_id:'shared-fixture',engine:'codex',usage:{input_tokens:60000,cache_read_input_tokens:4000,context_window:128000}})")
    expect(page.locator('#ctxRingLabel')).to_have_text('50%')
    assert page.locator('#ctxRing').get_attribute('data-tip') == '50% of context used'
    page.locator('#ctxRing').hover()
    page.evaluate("receiveEvent({type:'conversation:started',session_id:'shared-fixture',engine:'codex',runId:42,prompt:'Continue'});receiveEvent({type:'result',subtype:'error',session_id:'shared-fixture',engine:'codex',runId:42,result:'Request failed',usage:{input_tokens:0,output_tokens:0}})")
    expect(page.locator('#ctxRingLabel')).to_have_text('50%')
    page.evaluate("setRunning(true)")
    expect(page.locator('#composerSpeed')).to_be_visible()
    expect(page.locator('#composerSpeedText')).to_have_text('Generating…')
    page.evaluate("setRunning(false)")
    page.evaluate("changeLanguage('zh-CN')")
    expect(page.locator('.ctx-tip')).to_contain_text('上下文已用 50%')
    assert page.locator('#ctxRingLabel').inner_text() == '50%'
    page.evaluate("document.querySelector('#newSessionBtn').click()")
    expect(page.locator('#composerMetrics')).to_be_hidden()
    expect(page.locator('.ctx-tip')).to_have_count(0)
    assert page.locator('#ctxRing').get_attribute('data-tip') is None
    expect(page.locator('#composerTokensText')).to_have_text('')
    expect(page.locator('#composerSpeedText')).to_have_text('')
    expect(page.locator('#composerTokens')).to_be_hidden()
    expect(page.locator('#composerSpeed')).to_be_hidden()
    page.evaluate("changeLanguage('en')")
    page.locator('#newSessionBtn').click()
    expect(page.locator('#ctxRing')).to_be_hidden()
    expect(page.locator('#usageDot')).to_have_count(0)
    page.close()
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda error:errors.append(str(error)))
    page.add_init_script(bridge.replace("onConversationEvent:()=>{},onConversationGoal:", "onConversationEvent:fn=>window.receiveEvent=fn,onConversationGoal:")
        .replace("onApiRouterState:()=>{}", "onApiRouterState:fn=>window.updateRouter=fn"))
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=claude&conversation=shared-fixture',wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.evaluate("receiveEvent({type:'gui:usage',session_id:'shared-fixture',engine:'claude',usage:{input_tokens:40000}})")
    expect(page.locator('#ctxRing')).to_be_hidden()
    page.evaluate("updateRouter({enabled:true,models:['fixture-model'],providers:[{models:[{id:'fixture-model',contextWindow:128000}]}]})")
    expect(page.locator('#ctxRingLabel')).to_have_text('31%')
    assert page.locator('#ctxRing').get_attribute('data-tip') == '31% of context used'
    page.evaluate("updateRouter({enabled:true,models:['fixture-model'],providers:[{models:[{id:'fixture-model'}]}]})")
    expect(page.locator('#ctxRing')).to_be_hidden()
    page.evaluate("updateRouter({enabled:true,models:['fixture-model'],providers:[{models:[{id:'fixture-model',maxContext:1000000}]}]})")
    expect(page.locator('#ctxRingLabel')).to_have_text('4%')
    page.evaluate("receiveEvent({type:'gui:usage',session_id:'shared-fixture',engine:'claude',usage:{input_tokens:40000,context_window:258400}})")
    expect(page.locator('#ctxRingLabel')).to_have_text('15%')
    assert page.locator('#ctxRing').get_attribute('data-tip') == '15% of context used'
    page.close()
    # Goal draft mode: the criterion chip feeds into goal-start.
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(bridge)
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=claude',wait_until='networkidle')
    page.wait_for_function('uiReady')
    expect(page.locator('#goalToggle')).to_be_hidden()
    page.locator('#input').fill('/goal')
    page.locator('#input').press('Enter')
    expect(page.locator('#goalChipRow')).to_be_visible()
    expect(page.locator('#goalToggle')).to_be_visible()
    page.locator('#goalChipRow .goal-chip',has_text='+ Criterion').click()
    page.locator('#goalCriterionInput').fill('npm test passes')
    page.locator('#goalCriterionInput').press('Enter')
    expect(page.locator('#goalChipRow')).to_contain_text('Criterion: npm test passes')
    page.locator('#input').fill('Fix the flaky test')
    page.locator('#input').press('Enter')
    assert page.evaluate('goalPayload.criterion') == 'npm test passes'
    assert page.evaluate('goalPayload.objective') == 'Fix the flaky test'
    expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('Goal ·')
    page.close()
    # Relationship-first sync center. Work only with the in-page bridge and synthetic conversations.
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(bridge.replace("onConversationEvent:()=>{},", """
      onConversationEvent:fn=>{
        const listeners=window.syncChatListeners??=new Set();
        listeners.add(fn);
        window.receiveEvent=event=>listeners.forEach(cb=>cb(event));
        return ()=>listeners.delete(fn);
      },
    """)
        .replace("apiRouterGetState:async()=>({enabled:true,models:['fixture-model']}),", """
      apiRouterGetState:async()=>({enabled:true,models:['fixture-model']}),
      onCodexSyncChanged:fn=>{
        window.codexSyncListeners=(window.codexSyncListeners||[]).concat(fn);
        window.deliverCodexSync=event=>{for(const listener of window.codexSyncListeners)listener(event);};
      },
      codexSyncOverview:async()=>{
        if(window.holdOverview)await new Promise(resolve=>window.releaseOverview=resolve);
        return {ok:true,...structuredClone(window.syncOverview)};
      },
      onDataMigrationProgress:fn=>{window.deliverMigrationProgress=fn;},
      codexDataExport:async ids=>{
        window.exportedIds=ids;
        if(window.holdExport)await new Promise(resolve=>window.releaseExport=resolve);
        if(window.exportProblem)return {ok:false,error:window.exportProblem};
        return {ok:true,exported:ids.map(id=>({id}))};
      },
      codexDesktopImport:async ids=>{
        window.importedIds=ids;
        if(window.holdImport)await new Promise(resolve=>window.releaseImport=resolve);
        return {ok:true,imported:ids.map(id=>({id})),updated:[],skipped:[]};
      },
      codexSyncApply:async operations=>{
        window.syncOperations=operations;
        if(window.holdSyncApply)await new Promise(resolve=>window.releaseSyncApply=resolve);
        return {ok:true,results:operations.map(operation=>window.failApply?{ok:false,error:'Preview expired'}:
          {ok:true,id:operation.id,direction:operation.direction?'overwrite-'+operation.direction:'push',pushedMessages:2})};
      },
      codexLinkAction:async(action,id,threadId)=>{
        window.linkActions=(window.linkActions||[]).concat({action,id,threadId});
        if(action==='pause'||action==='resume')window.syncOverview.linked.find(p=>p.id===id).paused=action==='pause';
        return {ok:true,id:id||'restored-copy',threadId};
      },
    """))
    page.add_init_script("""(() => {
      const now=Date.now();
      window.syncOverview = {
        camellia:[{id:'local-only',title:'Local only'},{id:'push',title:'Camellia changed'}],
        linked:[
          {id:'push',threadId:'remote-push',title:'Camellia changed',codexTitle:'Shared push',action:'push',pushedMessages:2,token:'push-token',
            lastShared:{text:'Shared baseline'},localTail:[{role:'assistant',text:'Example answer'}]},
          {id:'pull',threadId:'remote-pull',title:'Codex changed',codexTitle:'Shared pull',action:'pull',addedMessages:1,token:'pull-token'},
          {id:'synced',threadId:'remote-synced',title:'Already synced',codexTitle:'Shared synced',action:'reconcile'},
          {id:'conflict',threadId:'remote-conflict',title:'Diverged chat',codexTitle:'Shared conflict',action:'conflict',incoming:7,outgoing:1,token:'conflict-token',
            lastShared:{role:'assistant',text:'Long shared message '.repeat(80)},localTail:[{role:'user',text:'Local tail'}],codexTail:[{role:'user',text:'Remote tail'}]},
          {id:'other',threadId:'remote-other',title:'Other account',action:'review',accountStatus:'other-account',error:'This Codex conversation is not visible to the current ChatGPT account. Sync is paused.'},
          {id:'invalid',threadId:'remote-invalid',title:'Missing',action:'review',accountStatus:null,error:'The session no longer exists in the Codex desktop app'}
        ].map((plan,i)=>({lastVerifiedAt:now-i*350000,accountStatus:'current',activity:[{at:now-i*350000,action:'pull',count:3}],...plan})),
        codex:[{id:'remote-only',title:'Remote only',origin:'codex-desktop',importable:true},{id:'cli-only',title:'CLI only',origin:'codex-cli',importable:true},
          {id:'remote-push',title:'Shared push',origin:'codex-desktop',importable:true}],
        review:[{id:'old-export',title:'Old export',reason:'This Codex session was exported by Camellia but has no active link.',importable:true,reconnectable:true,suggestedConversationId:'local-only'}]
      };
    })();""")
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=claude',wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('#importBtn').click()
    expect(page.locator('#importMask')).to_be_visible()
    expect(page.locator('#codexDataSwitch')).to_have_count(0)
    dialog = page.locator('.codex-data-dialog')
    links = page.locator('#syncLinkedList')
    pending = page.locator('#syncPendingList')
    def sync_row(title, parent=links):
        return parent.locator('.sync-session-row').filter(has=page.locator('.sync-session-title',has_text=title))
    def detail(title, parent=links):
        row = sync_row(title, parent).locator('.sync-select')
        if row.get_attribute('aria-expanded') != 'true':
            row.click()
        expect(row).to_have_attribute('aria-expanded','true')
        expect(page.locator('#syncDetail')).to_be_visible()
    def sync_progress(row=None):
        expect(dialog.locator('[role="progressbar"]:visible')).to_have_count(1)
        expect(page.locator('#syncProgressTrack')).to_be_in_viewport(ratio=1)
        if row is not None:
            expect(row).to_have_attribute('aria-busy','true')
    def sync_idle():
        expect(page.locator('#syncProgress')).to_be_hidden()
        expect(dialog.locator('[role="progressbar"]:visible')).to_have_count(0)
        expect(dialog.locator('.sync-session-row[aria-busy="true"]')).to_have_count(0)
    def delete_prompt(title, parent=links):
        detail(title, parent)
        if parent == links:
            page.locator('#syncMore').click()
            expect(page.locator('#syncKeepBoth')).to_have_count(0)
            expect(page.locator('#syncManage [role="menuitem"]:visible')).to_have_count(2)
        page.locator('#syncDelete').click()
        expect(page.locator('#syncDeleteConfirm')).to_be_visible()
        expect(page.locator('#syncDetail button:visible')).to_have_count(2)
    expect(page.locator('#syncLinkedCount')).to_have_text('6')
    expect(links.locator('.sync-session-row')).to_have_count(6)
    expect(page.locator('#syncPendingCount')).to_have_text('3')
    expect(pending).to_be_hidden()
    push_row = sync_row('Shared push')
    expect(push_row).to_contain_text('Camellia changed')
    expect(push_row).to_contain_text('Account matches')
    expect(push_row).to_contain_text('Last sync')
    expect(push_row).to_contain_text('Pending push ↑2')
    expect(sync_row('Codex changed')).to_contain_text('Pending pull ↓1')
    expect(sync_row('Already synced').locator('.sync-state-synced svg')).to_be_visible()
    expect(sync_row('Other account')).to_contain_text('Account not visible')
    expect(sync_row('Missing')).to_contain_text('Invalid link')
    expect(sync_row('Diverged chat')).to_contain_text('Conflict ↑1 ↓7')
    expect(links).not_to_contain_text('Not synced')
    expect(page.locator('#syncPending summary')).to_be_in_viewport()
    page.locator('#syncPending summary').click()
    expect(page.locator('#syncCamelliaCount')).to_have_text('1')
    expect(page.locator('#syncCodexCount')).to_have_text('2')
    expect(pending).to_contain_text('Local only')
    expect(pending).not_to_contain_text('Camellia changed')
    expect(pending).not_to_contain_text('Remote only')
    sync_row('Local only',pending).locator('.sync-row-action').click()
    page.wait_for_function("window.exportedIds?.[0]==='local-only'")
    page.locator('#syncFromCodex').click()
    expect(pending).to_contain_text('Remote only')
    expect(pending).not_to_contain_text('Shared push')
    expect(pending).not_to_contain_text('CLI only')
    page.locator('#syncShowOther').check()
    expect(pending).to_contain_text('CLI only')
    page.locator('#syncSearch').fill('REMOTE')
    expect(pending.locator('.sync-session-row')).to_have_count(1)
    expect(pending).to_contain_text('Remote only')
    page.locator('#syncSearch').fill('not in the list')
    expect(pending).to_contain_text('No matching conversations')
    page.locator('#syncSearch').fill('')
    page.locator('#syncShowOther').uncheck()
    remote = sync_row('Remote only',pending)
    page.evaluate('window.holdImport=true')
    remote.locator('.sync-row-action').click()
    page.wait_for_function("window.importedIds?.[0]==='remote-only'")
    sync_progress(remote)
    expect(remote.locator('.sync-row-action')).to_have_text('Setting up…')
    expect(remote.locator('.sync-row-action')).to_be_disabled()
    expect(remote.locator('.sync-session-subtitle')).to_have_text('Sync to Camellia')
    page.evaluate("window.holdImport=false;window.releaseImport()")
    sync_idle()
    detail('Old export',pending)
    page.locator('#syncLinkAction').click()
    page.wait_for_function("window.linkActions?.some(action=>action.action==='reconnect')")
    detail('Old export',pending)
    page.locator('#syncRestore').click()
    page.wait_for_function("window.linkActions?.some(action=>action.action==='restore')")
    page.locator('#syncPending summary').click()
    detail('Other account')
    expect(page.locator('#syncOpenCodex')).to_be_hidden()
    expect(page.locator('#syncNow')).to_have_text('Retry')
    expect(page.locator('#syncDelete')).to_be_hidden()
    detail('Shared push')
    expect(page.locator('#syncDetail')).to_contain_text('Shared baseline')
    assert push_row.evaluate('row=>row.nextElementSibling?.id') == 'syncDetail'
    push_row.locator('.sync-select').press('Enter')
    expect(page.locator('#syncDetail')).to_be_hidden()
    detail('Shared push')
    expect(page.locator('#syncUnlink')).to_be_hidden()
    expect(page.locator('#syncOpenConversation')).to_be_visible()
    page.locator('#syncOpenCodex').click()
    page.wait_for_function("window.linkActions.some(a=>a.action==='open-codex'&&a.threadId==='remote-push'&&a.id==='push')")
    page.locator('#syncToggleActivity').click()
    expect(page.locator('#syncActivity')).to_contain_text('Pulled from Codex')
    page.locator('#syncPause').click()
    expect(push_row).to_contain_text('Paused')
    expect(page.locator('#syncPause')).to_have_text('Resume automatic sync')
    expect(page.locator('#syncActivity')).to_be_visible()
    page.locator('#syncPause').click()
    expect(push_row).to_contain_text('Pending push')
    page.evaluate("window.holdSyncApply=true;window.failApply=true")
    page.locator('#syncNow').click()
    page.wait_for_function("window.syncOperations?.[0]?.token==='push-token'")
    sync_progress(push_row)
    expect(push_row).to_contain_text('Syncing')
    expect(page.locator('#syncNow')).to_be_disabled()
    page.evaluate("""() => {
      const p=window.syncOverview.linked[0];p.token='fresh';p.activity.unshift({action:'error',error:'Preview expired',at:Date.now()});
      window.holdSyncApply=false;window.releaseSyncApply();
    }""")
    sync_idle()
    expect(page.locator('#importError')).to_contain_text('Preview expired')
    expect(page.locator('#syncNow')).to_have_text('Retry')
    page.evaluate("window.failApply=false;window.syncOverview.linked[0].activity.shift()")
    page.locator('#syncNow').click()
    page.wait_for_function("window.syncOperations[0].token==='fresh'")
    sync_idle()
    expect(page.locator('#importError')).to_be_hidden()
    page.evaluate("window.deliverCodexSync({phase:'preview',sessionId:'pull',action:'pull'})")
    sync_progress(sync_row('Shared pull'))
    expect(sync_row('Shared pull')).to_contain_text('Syncing')
    page.evaluate("window.deliverCodexSync({phase:'complete',sessionId:'pull',ok:true,addedMessages:1})")
    sync_idle()
    detail('Shared conflict')
    expect(page.locator('#syncChanges')).to_be_hidden()
    assert len(page.locator('#syncDetailText').inner_text()) < 400
    page.locator('#syncToggleChanges').click()
    expect(page.locator('#syncChanges')).to_be_visible()
    expect(page.locator('#syncChanges')).to_contain_text('Local tail')
    expect(page.locator('#syncChanges')).to_contain_text('Remote tail')
    expect(page.locator('#syncNow')).to_be_hidden()
    page.locator('#syncBranch').click()
    page.wait_for_function("window.linkActions?.some(action=>action.action==='branch')")
    detail('Shared conflict')
    expect(page.locator('#syncManage')).to_be_hidden()
    page.locator('#syncMore').click()
    expect(page.locator('#syncManage')).to_be_visible()
    expect(page.locator('#syncMore')).to_have_attribute('aria-expanded','true')
    expect(page.locator('#syncUseCamellia')).to_be_visible()
    expect(page.locator('#syncUseCodex')).to_be_visible()
    expect(page.locator('#syncUseCamellia')).to_be_focused()
    page.keyboard.press('ArrowDown')
    expect(page.locator('#syncUseCodex')).to_be_focused()
    dialog.screenshot(path=str(preview/'codex-sync-conflict-menu.png'),animations='disabled')
    page.locator('#syncUseCodex').click()
    expect(page.locator('#syncManage')).to_be_hidden()
    expect(page.locator('#syncOverwriteConfirm')).to_be_visible()
    expect(page.locator('#syncOverwriteTitle')).to_have_text('Overwrite Camellia with Codex?')
    expect(page.locator('#syncOverwriteText')).to_contain_text('Replace 1 divergent Camellia messages')
    page.locator('#syncOverwriteCancel').click()
    expect(page.locator('#syncOverwriteConfirm')).to_be_hidden()
    expect(page.locator('#syncDetailContent')).to_be_visible()
    page.locator('#syncMore').click()
    page.locator('#syncUseCodex').click()
    page.locator('#syncOverwriteSubmit').click()
    page.wait_for_function("window.syncOperations?.[0]?.direction==='pull'&&window.syncOperations[0].token==='conflict-token'")
    sync_idle()
    expect(page.locator('#syncRestartNotice')).to_be_hidden()
    detail('Shared conflict')
    page.locator('#syncMore').click()
    page.locator('#syncUseCamellia').click()
    expect(page.locator('#syncOverwriteTitle')).to_have_text('Overwrite Codex with Camellia?')
    expect(page.locator('#syncOverwriteText')).to_contain_text('Replace 7 divergent Codex messages')
    page.locator('#syncOverwriteSubmit').click()
    page.wait_for_function("window.syncOperations?.[0]?.direction==='push'&&window.syncOperations[0].token==='conflict-token'")
    sync_idle()
    expect(page.locator('#syncRestartNotice')).to_be_visible()
    expect(page.locator('#syncRestartNotice')).to_contain_text('Diverged chat')
    expect(page.locator('#syncRestartNotice')).to_contain_text('restart it and reopen the conversation')
    page.set_viewport_size({'width':393,'height':873})
    expect(page.locator('#syncRestartNotice')).to_be_in_viewport(ratio=1)
    assert dialog.evaluate("el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().height<=innerHeight")
    dialog.screenshot(path=str(preview/'codex-sync-restart-notice-mobile.png'),animations='disabled')
    page.set_viewport_size({'width':1200,'height':820})
    page.evaluate("window.CamelliaI18n.setLanguage('zh-CN')")
    expect(page.locator('#syncRestartNotice')).to_contain_text('若 ChatGPT 正开着，请重启并重新打开该会话查看新历史')
    page.evaluate("window.CamelliaI18n.setLanguage('en')")
    page.locator('#importCancel').click()
    page.locator('#importBtn').click()
    expect(page.locator('#importMask')).to_be_visible()
    expect(page.locator('#syncRestartNotice')).to_be_hidden()
    detail('Shared conflict')
    page.locator('#syncMore').click()
    page.keyboard.press('Escape')
    expect(page.locator('#syncManage')).to_be_hidden()
    expect(page.locator('#importMask')).to_be_visible()
    detail('Shared synced')
    page.locator('#syncMore').click()
    page.locator('#syncUnlink').click()
    page.wait_for_function("window.linkActions?.some(action=>action.action==='unlink')")
    page.evaluate("""() => {
      window.localDeletedIds=[];
      const command=window.dshDesktop.conversationCommand;
      window.dshDesktop.conversationCommand=async args=>{
        if(args.action==='delete-session') window.localDeletedIds.push(args.payload.id);
        return command(args);
      };
    }""")
    page.locator('#syncPending summary').click()
    page.locator('#syncFromCamellia').click()
    delete_prompt('Local only',pending)
    expect(page.locator('#syncDeleteScope')).to_be_hidden()
    page.locator('#syncDeleteSubmit').click()
    page.wait_for_function("window.localDeletedIds?.includes('local-only')")
    page.locator('#syncFromCodex').click()
    delete_prompt('Remote only',pending)
    expect(page.locator('#syncDeleteScope')).to_be_hidden()
    page.locator('#syncDeleteSubmit').click()
    page.wait_for_function("window.linkActions?.some(action=>action.action==='delete-codex'&&action.threadId==='remote-only')")
    delete_prompt('Shared push')
    expect(page.locator('#syncDeleteScope')).to_have_value('camellia')
    page.locator('#syncDeleteScope').select_option('codex')
    expect(page.locator('#syncDeleteSubmit')).to_have_text('Delete Codex conversation')
    page.keyboard.press('Escape')
    expect(page.locator('#syncDeleteConfirm')).to_be_hidden()
    expect(page.locator('#importMask')).to_be_visible()
    page.locator('#syncMore').click()
    page.locator('#syncDelete').click()
    expect(page.locator('#syncDeleteScope')).to_have_value('camellia')
    page.locator('#syncDeleteScope').select_option('both')
    expect(page.locator('#syncDeleteSubmit')).to_have_text('Delete both')
    page.locator('#syncDeleteSubmit').click()
    page.wait_for_function("window.linkActions?.some(action=>action.action==='delete-codex'&&action.threadId==='remote-push')&&window.localDeletedIds?.includes('push')")
    page.locator('#syncFromCamellia').click()
    page.evaluate("""() => {
      window.syncOverview.camellia.push({id:'live-row',title:'Live row'});
      window.deliverCodexSync({phase:'refresh'});
    }""")
    expect(pending).to_contain_text('Live row')
    page.evaluate("window.syncOverview.camellia.push({id:'refresh-row',title:'Refreshed row'});window.holdOverview=true")
    page.locator('#syncRefresh').click()
    sync_progress()
    page.evaluate("window.holdOverview=false;window.releaseOverview()")
    expect(pending).to_contain_text('Refreshed row')
    sync_idle()
    page.evaluate("window.CamelliaI18n.setLanguage('zh-CN')")
    expect(page.locator('#syncRelationships summary')).to_contain_text('同步关系')
    expect(page.locator('#syncPending summary')).to_contain_text('待接入会话')
    expect(pending).to_contain_text('未同步')
    expect(links).to_contain_text('待推送 ↑2')
    page.locator('#syncPending summary').click()
    page.evaluate("document.querySelector('#syncBody').scrollTop=0")
    detail('Shared push')
    dialog.screenshot(path=str(preview/'codex-sync-relationships.png'),animations='disabled')
    page.evaluate("window.syncOverview.linked[0].title='超长的会话标题'.repeat(36)")
    page.locator('#syncRefresh').click()
    sync_idle()
    for width,height in [(1200,820),(393,873),(360,800),(844,390)]:
        page.set_viewport_size({'width':width,'height':height})
        expect(page.locator('#syncPending summary')).to_be_in_viewport()
        assert dialog.evaluate("""el=> el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().height<=innerHeight &&
            [...el.querySelectorAll('.sync-body, .sync-session-row, #syncDetail')].every(n=>n.scrollWidth<=n.clientWidth+1)""")
        if width==393:
            dialog.screenshot(path=str(preview/'codex-sync-relationships-mobile.png'),animations='disabled')
    for width,height in [(393,873),(844,390)]:
        page.set_viewport_size({'width':width,'height':height})
        detail('Shared conflict')
        page.locator('#syncMore').click()
        expect(page.locator('#syncManage')).to_be_visible()
        expect(page.locator('#syncManage')).to_be_in_viewport(ratio=1)
        assert page.locator('#syncManage').evaluate("menu=>{const r=menu.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&menu.scrollWidth<=menu.clientWidth+1}")
        if width==393:
            expect(page.locator('#syncUseCamellia')).to_contain_text('以 Camellia 为准覆盖 Codex')
            dialog.screenshot(path=str(preview/'codex-sync-conflict-menu-mobile.png'),animations='disabled')
        page.keyboard.press('Escape')
        expect(page.locator('#syncManage')).to_be_hidden()
    page.locator('#syncPending summary').click()
    page.locator('#syncFromCodex').click()
    expect(pending).to_contain_text('Remote only')
    page.evaluate("window.CamelliaI18n.setLanguage('en')")
    page.set_viewport_size({'width':390,'height':844})
    page.emulate_media(color_scheme='dark')
    page.locator('#syncRelationships summary').click()
    expect(links).to_be_hidden()
    expect(page.locator('#syncSearch')).to_be_visible()
    dialog.screenshot(path=str(preview/'codex-sync-pending.png'),animations='disabled')
    page.keyboard.press('Escape')
    expect(page.locator('#importMask')).to_be_hidden()
    page.set_viewport_size({'width':1200,'height':820})
    page.evaluate('window.syncOverview.linked=[];window.syncOverview.camellia=[]')
    page.locator('#importBtn').click()
    expect(links).to_contain_text('No sync relationships yet')
    expect(pending).to_be_visible()
    expect(page.locator('#syncFromCodex')).to_have_attribute('aria-pressed','true')
    # Reproduce the clipped alert with the list full, including a busy-to-idle
    # transition on an unlinked session and a race after the user clicks.
    page.keyboard.press('Escape')
    page.emulate_media(color_scheme='light')
    page.evaluate("""() => {
      window.CamelliaI18n.setLanguage('zh-CN');
      window.syncOverview={linked:[],codex:[],review:[],camellia:Array.from({length:26},(_,i)=>({
        id:'pending-'+i,title:i===0?'前端界面调整':i===1?'实验记录整理':'测试会话 '+i,busy:i===0
      }))};
      window.exportedIds=[];
    }""")
    page.set_viewport_size({'width':870,'height':870})
    page.locator('#importBtn').click()
    expect(pending.locator('.sync-session-row')).to_have_count(26)
    first = sync_row('前端界面调整',pending)
    second = sync_row('实验记录整理',pending)
    expect(first).to_contain_text('会话忙碌中')
    expect(first.locator('.sync-row-action')).to_be_disabled()
    expect(second.locator('.sync-row-action')).to_be_enabled()
    page.evaluate("""() => {
      window.syncOverview.camellia[0].busy=false;
      window.receiveEvent({type:'conversation:activity',session_id:'pending-0',activity:null});
    }""")
    expect(first.locator('.sync-row-action')).to_be_enabled()
    expect(first).to_contain_text('未同步')
    assert page.evaluate('window.exportedIds.length') == 0
    page.evaluate("""() => {
      window.syncOverview.camellia[0].busy=true;
      window.receiveEvent({type:'conversation:activity',session_id:'pending-0',activity:'running'});
      window.syncOverview.camellia[1].busy=true;
      window.exportProblem='Wait for each selected conversation to finish before exporting.';
    }""")
    expect(first.locator('.sync-row-action')).to_be_disabled()
    second.locator('.sync-row-action').click()
    alert = page.locator('#importError')
    expect(alert).to_contain_text('实验记录整理')
    expect(alert).to_contain_text('请等会话空闲后再试')
    sync_idle()
    expect(second.locator('.sync-row-action')).to_be_disabled()
    page.locator('#syncRelationships summary').click()
    for width,height in [(870,870),(393,873),(844,390)]:
        page.set_viewport_size({'width':width,'height':height})
        page.locator('#syncBody').evaluate('body=>body.scrollTop=body.scrollHeight')
        expect(alert).to_be_in_viewport(ratio=1)
        assert alert.evaluate("""el => el.clientHeight>=parseFloat(getComputedStyle(el).lineHeight) &&
          el.scrollHeight<=el.clientHeight+1 && el.getBoundingClientRect().bottom<=document.querySelector('#syncBody').getBoundingClientRect().top""")
        assert page.locator('#syncBody').evaluate('body=>body.scrollTop>0')
        page.locator('#syncBody').evaluate('body=>body.scrollTop=0')
        if width==870:
            dialog.screenshot(path=str(preview/'codex-sync-busy.png'),animations='disabled')
    # A single fixed progress bar covers setup and the subsequent overview check.
    page.set_viewport_size({'width':870,'height':870})
    page.evaluate("""() => {
      window.exportProblem=null;
      window.holdExport=true;
      window.syncOverview.camellia[1].busy=false;
      window.receiveEvent({type:'conversation:activity',session_id:'pending-1',activity:null});
    }""")
    expect(second.locator('.sync-row-action')).to_be_enabled()
    second.locator('.sync-row-action').click()
    page.wait_for_function("typeof window.releaseExport==='function'")
    expect(alert).to_be_hidden()
    sync_progress(second)
    expect(page.locator('#syncProgressText')).to_have_text('正在创建 Codex 会话…')
    expect(second.locator('.sync-row-action')).to_have_text('建立中…')
    expect(second.locator('.sync-row-action')).to_be_disabled()
    expect(second.locator('.sync-session-subtitle')).to_have_text('同步到 Codex')
    expect(first.locator('.sync-row-action')).to_have_text('建立同步')
    page.locator('#syncProgressBar').evaluate("el=>{const a=el.getAnimations()[0];if(a){a.pause();a.currentTime=500;}}")
    dialog.screenshot(path=str(preview/'codex-sync-single-progress.png'))
    page.emulate_media(reduced_motion='reduce')
    for width,height in [(360,800),(844,390)]:
        page.set_viewport_size({'width':width,'height':height})
        sync_progress(second)
        assert second.evaluate('el=>el.scrollWidth<=el.clientWidth')
        assert page.locator('#syncProgressBar').evaluate("el=>getComputedStyle(el).animationName==='none'")
    page.locator('#syncBody').evaluate('body=>body.scrollTop=body.scrollHeight')
    page.evaluate("window.deliverMigrationProgress({phase:'codex-export',percent:60})")
    sync_progress(second)
    expect(page.locator('#syncProgressTrack')).to_have_attribute('aria-valuenow','60')
    page.evaluate("window.holdOverview=true;window.holdExport=false;window.releaseExport()")
    expect(page.locator('#syncProgressText')).to_have_text('正在检查更新…')
    sync_progress(second)
    assert page.locator('#syncProgressTrack').get_attribute('aria-valuenow') is None
    expect(second.locator('.sync-row-action')).to_be_disabled()
    page.evaluate("window.holdOverview=false;window.releaseOverview()")
    sync_idle()
    expect(second.locator('.sync-row-action')).to_be_enabled()
    page.close()
    # Flat confirmations need their own insets even when the workspace form has none.
    def check_session_confirmation(dialog):
        expect(dialog.locator('.perm-deny')).to_be_focused()
        insets = dialog.evaluate("""el => {
          const box = el.getBoundingClientRect();
          const heading = el.querySelector('.perm-title').getBoundingClientRect();
          const confirm = el.querySelector('.perm-allow').getBoundingClientRect();
          return [heading.top - box.top, heading.left - box.left, box.right - confirm.right, box.bottom - confirm.bottom];
        }""")
        assert min(insets) >= 16, insets
        assert dialog.evaluate("el => [el, el.querySelector('p')].every(node => node.scrollWidth <= node.clientWidth)")

    # Imported sessions offer a guarded manual sync from their action menu.
    page = browser.new_page(viewport={'width':1200,'height':820})
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.add_init_script(bridge.replace("id:'another-session',title:'Another task'","id:'another-session',title:'Another task '+'W'.repeat(160),imported:true")
        .replace("apiRouterGetState:async()=>({enabled:true,models:['fixture-model']}),",
        "apiRouterGetState:async()=>({enabled:true,models:['fixture-model']}),codexDesktopSessions:async()=>({ok:true,sessions:[]}),codexSyncSessions:async()=>({ok:true,sessions:[]}),codexSyncPreview:async id=>({ok:true,id,action:'pull',addedMessages:2,token:'preview-token'}),codexDesktopSync:async (id,token)=>{window.synced=id;window.syncToken=token;return {ok:true,id,messages:7,addedMessages:2};},"))
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=claude',wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.locator('[data-sid="another-session"] .session-more').click()
    page.get_by_role('menuitem', name='Delete conversation', exact=True).click()
    check_session_confirmation(page.locator('#deleteMask [role=dialog]'))
    page.set_viewport_size({'width':360,'height':800})
    page.evaluate("window.CamelliaI18n.setLanguage('zh-CN')")
    expect(page.locator('#deleteDialogTitle')).to_have_text('删除对话')
    check_session_confirmation(page.locator('#deleteMask [role=dialog]'))
    page.keyboard.press('Escape')
    expect(page.locator('#deleteMask')).to_be_hidden()
    page.evaluate("window.CamelliaI18n.setLanguage('en')")
    page.set_viewport_size({'width':1200,'height':820})
    page.locator('[data-sid="another-session"] .session-more').click()
    page.locator('.dsh-pop .pop-row',has_text='Sync with Codex desktop').click()
    expect(page.locator('#syncMask')).to_be_visible()
    check_session_confirmation(page.locator('#syncMask [role=dialog]'))
    expect(page.locator('#syncTitle')).to_contain_text('Another task')
    expect(page.locator('#syncMask')).to_contain_text('Only the verified new messages shown in this preview will be transferred.')
    page.keyboard.press('Escape')
    expect(page.locator('#syncMask')).to_be_hidden()
    assert page.evaluate('window.synced||null') is None
    page.locator('[data-sid="another-session"] .session-more').click()
    page.locator('.dsh-pop .pop-row',has_text='Sync with Codex desktop').click()
    page.locator('#syncCancel').click()
    expect(page.locator('#syncMask')).to_be_hidden()
    assert page.evaluate('window.synced||null') is None
    page.locator('[data-sid="another-session"] .session-more').click()
    page.locator('.dsh-pop .pop-row',has_text='Sync with Codex desktop').click()
    page.locator('#syncConfirm').click()
    expect(page.locator('#syncMask')).to_be_hidden()
    page.wait_for_function("window.synced==='another-session'")
    assert page.evaluate('window.syncToken') == 'preview-token'
    page.close()
    page = browser.new_page(viewport={'width': 1200, 'height': 820})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge.replace('onConversationEvent:()=>{}', 'onConversationEvent:fn=>{window.deliverEvent=fn;}'))
    page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=claude&conversation=shared-fixture', wait_until='networkidle')
    page.wait_for_function('uiReady')
    page.evaluate("""() => {
      const emit = event => deliverEvent({session_id:'shared-fixture',engine:'claude',runId:700,...event});
      window.compactEmit = emit;
      emit({type:'conversation:started',prompt:'Continue the experiment',userSeq:3});
      emit({type:'stream_event',event:{type:'content_block_start',index:0,content_block:{type:'text',text:''}}});
      emit({type:'stream_event',event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Progress before compaction.'}}});
      emit({type:'conversation:continued'});
      emit({type:'stream_event',event:{type:'content_block_start',index:0,content_block:{type:'text',text:''}}});
      emit({type:'stream_event',event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Verified after compaction.'}}});
    }""")
    expect(page.locator('#chat')).to_contain_text('Progress before compaction.')
    expect(page.locator('#chat')).to_contain_text('Verified after compaction.')
    assert page.locator('#chat').inner_text().count('Continue the experiment') == 1
    assert page.evaluate('running') is True
    page.evaluate("compactEmit({type:'result',subtype:'success',is_error:false,result:'Verified after compaction.'})")
    assert page.evaluate('running') is False
    expect(page.locator('.run-result')).to_have_count(1)
    page.close()
    # A send that is compacting has no committed user row yet. After a renderer
    # reload the optimistic message is restored from local state, adopted when
    # the run starts, and rolled back when compaction fails.
    for finish in ['started', 'failed']:
        page = browser.new_page(viewport={'width':1200,'height':820})
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(concurrent_bridge)
        page.goto((repo/'src/renderer/chat/workbench.html').as_uri()+'?harness=codex',wait_until='networkidle')
        page.wait_for_function('uiReady')
        pending_at = page.evaluate('Date.now()')
        page.evaluate('''async (pendingAt) => {
          sessionFixtures.set('restored-pending',{id:'restored-pending',title:'Restored pending',mtimeMs:Date.now(),
            currentEngine:'codex',activity:'running',compaction:{state:'running',native:true},live:null,
            messages:[{role:'user',seq:1,text:'Older request',at:pendingAt-60000},
                      {role:'assistant',engine:'codex',text:'Older answer',at:pendingAt-50000}]});
          localStorage.setItem('camellia-chat-pending-send:restored-pending',JSON.stringify(
            {id:'restored-send',text:'Compacting request',attachments:[],at:pendingAt}));
          await sidebar.load();
        }''', pending_at)
        page.locator('[data-sid="restored-pending"]').click()
        page.wait_for_function('context.sessionId === "restored-pending" && !loadingSession')
        expect(page.locator('.msg-user')).to_have_count(2)
        expect(page.locator('.msg-user').last).to_contain_text('Compacting request')
        expect(page.locator('.pending-send')).to_contain_text('Sending…')
        if finish == 'started':
            page.screenshot(path=str(preview/'pending-send-restored.png'),animations='disabled')
            page.evaluate('receiveEvent({type:"conversation:started",session_id:"restored-pending",engine:"codex",runId:77,displayText:"Compacting request",userSeq:3})')
            expect(page.locator('.msg-user')).to_have_count(2)
            expect(page.locator('.pending-send')).to_have_count(0)
            assert page.evaluate('''[...document.querySelectorAll('.msg-user')].at(-1).messageData.seq''') == 3
            assert page.evaluate('running') is True
            assert page.evaluate('localStorage.getItem("camellia-chat-pending-send:restored-pending")') is None
        else:
            page.evaluate('receiveStatus({sessionId:"restored-pending",text:"",compaction:{state:"failed",error:"Summary service unavailable"}})')
            expect(page.locator('.pending-send')).to_have_count(0)
            expect(page.locator('.msg-user').last).to_contain_text('Compacting request')
            failed = page.locator('.failed-send')
            expect(failed).to_have_attribute('data-error', 'Summary service unavailable')
            expect(failed).to_contain_text(re.compile('Failed to start.*Recover the context below'))
            assert page.evaluate('localStorage.getItem("camellia-chat-pending-send:restored-pending")') is None
        page.close()
    browser.close()
    assert not errors, errors
    print('PASS: question dialogs with full tool permissions, deferred answers, answer mapping, selection drafts, failed-submit retry and explicit skips; concurrent conversations, independent stop and approval, restored streams and drafts, harness locks, plus five-engine goal lifecycle and elapsed-time bars, logos, aligned composers, shared history, switch preferences, persistent drafts and attachments, reload, light/dark layouts')
