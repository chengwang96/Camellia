"""Harness switches happen on send and show inline handoff progress."""
from pathlib import Path
from playwright.sync_api import expect, sync_playwright


repo = Path(__file__).resolve().parents[1]
url = (repo / 'src/renderer/chat/workbench.html').as_uri()
bridge = r"""(() => {
  window.fixturePrefs = {mode:'markdown', warnOnSwitch:true, showOrigin:false};
  window.switches = [];
  window.sendRequests = [];
  window.handoffFiles = [];
  window.cancelled = 0;
  window.runningHandoff = JSON.parse(localStorage.getItem('handoff-fixture-running') || 'null');
  window.setRunningHandoff = value => {
    window.runningHandoff = value;
    if (value) localStorage.setItem('handoff-fixture-running', JSON.stringify(value));
    else localStorage.removeItem('handoff-fixture-running');
  };
  window.receiveEvent = () => {};
  const savedConversation = localStorage.getItem('handoff-fixture-state');
  window.fixtureConversation = savedConversation ? JSON.parse(savedConversation) : {
    id:'handoff-fixture', title:'Handoff task', origin:'codex', currentEngine:'codex', workspaceId:null, seq:2,
    messages:[
      {role:'user', seq:1, text:'Start the analysis'},
      {role:'assistant', seq:2, engine:'codex', text:'Initial answer'},
    ],
  };
  window.persistFixture = () => localStorage.setItem('handoff-fixture-state', JSON.stringify(window.fixtureConversation));
  const settingsFor = engine => ({model:engine+'-model', permissionMode:'default', connection:'api'});
  window.dshDesktop = new Proxy({
    sharedConversations:true,
    discussion:async()=>({ok:true, groups:[]}),
    workbenchSettings:async()=>({ok:true, conversations:window.fixturePrefs}),
    apiRouterGetState:async()=>({enabled:true, models:['codex-model','claude-model']}),
    onLanguageChanged:fn=>{ window.changeLanguage=fn; return ()=>{}; },
    onConversationEvent:callback=>{ window.receiveEvent=callback; },
    onConversationStatus:callback=>{ window.deliverStatus=callback; },
    conversationOpenHandoff:async payload=>{ window.handoffFiles.push(payload); return {ok:true}; },
    conversationSwitch:async payload=>{ window.switches.push(payload); return {ok:true}; },
    conversationHandoff:async payload=>{ window.switches.push(payload); return {ok:true}; },
    conversationCommand:async ({engine,action,payload})=>{
      if (action==='list-sessions') return {ok:true, sessions:[{...window.fixtureConversation, mtimeMs:Date.now()}], workspaces:[], pagination:{}};
      if (action==='load-session') return {ok:true, ...window.fixtureConversation,
        preferences:{...window.fixturePrefs}, settings:settingsFor(window.fixtureConversation.currentEngine),
        handoff:window.runningHandoff, activity:window.runningHandoff ? 'running' : null};
      if (action==='get-settings') return settingsFor(engine);
      if (action==='send') {
        window.sendRequests.push({engine, payload});
        return new Promise(resolve=>{ window.resolveFixtureSend=resolve; });
      }
      if (action==='cancel') { window.cancelled++; return {ok:true}; }
      if (action==='goal-get') return {ok:true, goal:null};
      if (action==='task-list') return {ok:true, tasks:[]};
      return {ok:true};
    },
  }, {get:(target,key)=>key in target ? target[key]
    : String(key).startsWith('on') ? ()=>()=>{} : async()=>({ok:true})});
})();"""


def finish_turn(page, engine, user_seq, run_id, reply='Claude answer'):
    page.evaluate("""({engine, userSeq, runId, reply}) => {
      resolveFixtureSend({ok:true, sessionId:'handoff-fixture', userSeq, runId});
      setTimeout(()=>receiveEvent({type:'conversation:started', session_id:'handoff-fixture', engine, runId,
        prompt:'Continue', displayText:'Continue', userSeq, attachments:[]}), 0);
      setTimeout(()=>receiveEvent({type:'result', subtype:'success', is_error:false, result:reply,
        session_id:'handoff-fixture', engine, runId, userSeq, assistantSeq:userSeq+1}), 10);
    }""", {'engine': engine, 'userSeq': user_seq, 'runId': run_id, 'reply': reply})


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)

    page = browser.new_page(viewport={'width': 1100, 'height': 820})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto(url + '?harness=codex&conversation=handoff-fixture', wait_until='networkidle')
    page.wait_for_function('uiReady && context.sessionId === "handoff-fixture"')

    # Choosing a harness only marks it as pending until the next message is sent.
    page.select_option('#engineSwitch', 'claude')
    expect(page.locator('#switchDialog')).to_be_visible()
    expect(page.locator('#switchMethod')).to_have_value('markdown')
    page.locator('#switchConfirm').click()
    expect(page.locator('#engineSwitch')).to_have_value('claude')
    expect(page.locator('#chat .switch-hint')).to_contain_text('Next message continues with Claude')
    assert page.evaluate('pendingSwitchFor()') == {'engine': 'claude', 'mode': 'markdown'}
    assert page.evaluate('switches.filter(call => !call.navigate).length') == 0
    assert page.evaluate('fixtureConversation.currentEngine') == 'codex'

    # Sending starts the Markdown handoff and shows its progress in the transcript.
    page.locator('#input').fill('Continue the analysis')
    page.locator('#input').press('Enter')
    page.wait_for_function('sendRequests.length === 1')
    assert page.evaluate('sendRequests[0].engine') == 'claude'
    assert page.evaluate('sendRequests[0].payload.switchMode') == 'markdown'
    assert page.evaluate('sendRequests[0].payload.switchFrom') == 'codex'
    page.evaluate("""() => deliverStatus({sessionId:'handoff-fixture',
      text:'Exporting conversation as Markdown…', handoff:{state:'running', from:'codex', to:'claude',
        mode:'markdown', stage:'exporting', startedAt:Date.now()-3000, elapsedMs:3000}})""")
    row = page.locator('.handoff-progress[data-state="running"]')
    expect(row).to_have_count(1)
    expect(row).to_contain_text('Exporting conversation as Markdown…')
    expect(row.locator('.context-compaction-duration')).to_contain_text('Elapsed')
    page.evaluate("""() => deliverStatus({sessionId:'handoff-fixture',
      text:'Starting a new session in the target engine with the handoff…', handoff:{state:'running',
        from:'codex', to:'claude', mode:'markdown', stage:'starting'}})""")
    expect(row).to_contain_text('Starting a new session in the target engine with the handoff…')
    expect(page.locator('.handoff-progress')).to_have_count(1)

    page.evaluate("""() => deliverStatus({sessionId:'handoff-fixture', text:'',
      handoff:{state:'completed', from:'codex', to:'claude', mode:'markdown', seq:5,
        file:'D:/handoff/overview.md', durationMs:42000}})""")
    completed = page.locator('.handoff-progress[data-seq="5"]')
    expect(completed).to_have_attribute('data-state', 'completed')
    expect(completed).to_contain_text('Markdown handoff: Codex → Claude')
    expect(completed.locator('.context-compaction-duration')).to_contain_text('42 seconds')
    expect(completed.locator('.handoff-open')).to_have_text('Open Markdown')
    completed.locator('.handoff-open').click()
    assert page.evaluate('handoffFiles[0]') == {'sessionId': 'handoff-fixture', 'file': 'D:/handoff/overview.md'}

    page.evaluate("""() => {
      runningHandoff = null;
      fixtureConversation.currentEngine = 'claude';
      fixtureConversation.seq = 7;
      fixtureConversation.messages = [
        {role:'user', seq:1, text:'Start the analysis'},
        {role:'assistant', seq:2, engine:'codex', text:'Initial answer'},
        {role:'notice', seq:5, engine:'claude', text:'Markdown handoff: codex → claude',
          file:'D:/handoff/overview.md', handoff:{from:'codex', to:'claude', mode:'markdown', durationMs:42000}},
        {role:'user', seq:6, text:'Continue the analysis'},
        {role:'assistant', seq:7, engine:'claude', text:'Claude answer'},
      ];
      persistFixture();
    }""")
    finish_turn(page, 'claude', 6, 31)
    page.wait_for_function('!running && loadedEngine === "claude" && pendingSwitchFor() === null')
    expect(page.locator('#engineSwitch')).to_have_value('claude')
    expect(page.locator('#chat .switch-hint')).to_have_count(0)
    assert page.evaluate('switches.filter(call => !call.navigate).length') == 0
    page.evaluate("changeLanguage('zh-CN')")
    expect(completed).to_contain_text('Markdown 交接：Codex → Claude')
    page.evaluate("changeLanguage('en')")
    expect(completed).to_contain_text('Markdown handoff: Codex → Claude')

    # The completed handoff stays visible in saved history without showing origins.
    page.reload(wait_until='networkidle')
    page.wait_for_function('uiReady && context.sessionId === "handoff-fixture"')
    saved = page.locator('.handoff-progress[data-seq="5"]')
    expect(saved).to_contain_text('Markdown handoff: Codex → Claude')
    expect(saved.locator('.context-compaction-duration')).to_contain_text('42 seconds')
    expect(saved.locator('.handoff-open')).to_be_visible()

    # A failed handoff stays inline and keeps the pending selection for retry;
    # the next attempt clears the failed marker and starts fresh progress.
    page.select_option('#engineSwitch', 'codex')
    expect(page.locator('#switchDialog')).to_be_visible()
    page.locator('#switchConfirm').click()
    expect(page.locator('#engineSwitch')).to_have_value('codex')
    page.locator('#input').fill('Try the handoff')
    page.locator('#input').press('Enter')
    page.wait_for_function('sendRequests.length === 1')
    page.evaluate("""() => deliverStatus({sessionId:'handoff-fixture', text:'Preparing engine…',
      handoff:{state:'running', from:'claude', to:'codex', mode:'markdown', stage:'preparing'}})""")
    expect(page.locator('.handoff-progress[data-state="running"]')).to_contain_text('Preparing engine…')
    page.evaluate("""() => {
      deliverStatus({sessionId:'handoff-fixture', text:'', handoff:{state:'failed', from:'claude', to:'codex',
        mode:'markdown', error:'Target unavailable', durationMs:1200}});
      resolveFixtureSend({ok:false, error:'The target engine could not accept the handoff. Target unavailable'});
    }""")
    page.wait_for_function('!sending')
    failed = page.locator('.handoff-progress[data-state="failed"]')
    expect(failed).to_contain_text('Markdown handoff failed')
    expect(failed).to_contain_text('Target unavailable')
    assert page.evaluate('pendingSwitchFor()') == {'engine': 'codex', 'mode': 'markdown'}
    expect(page.locator('#engineSwitch')).to_have_value('codex')
    expect(page.locator('#chat .switch-hint')).to_be_visible()

    page.locator('#input').fill('Try again')
    page.locator('#input').press('Enter')
    page.wait_for_function('sendRequests.length === 2')
    expect(page.locator('.handoff-progress[data-state="failed"]')).to_have_count(0)
    page.evaluate("""() => {
      deliverStatus({sessionId:'handoff-fixture', text:'', handoff:{state:'completed', from:'claude', to:'codex',
        mode:'markdown', seq:9, file:'D:/handoff/retry.md', durationMs:5000}});
    }""")
    finish_turn(page, 'codex', 9, 32, 'Codex answer')
    page.wait_for_function('!running && loadedEngine === "codex" && pendingSwitchFor() === null')
    expect(page.locator('.handoff-progress[data-seq="9"]')).to_contain_text('Markdown handoff: Claude → Codex')
    expect(page.locator('#engineSwitch')).to_have_value('codex')
    page.close()

    # Reloading mid-handoff restores both the inline progress and pending send.
    page = browser.new_page(viewport={'width': 1100, 'height': 820})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto(url + '?harness=codex&conversation=handoff-fixture', wait_until='networkidle')
    page.wait_for_function('uiReady && context.sessionId === "handoff-fixture"')
    page.select_option('#engineSwitch', 'claude')
    expect(page.locator('#switchDialog')).to_be_visible()
    page.locator('#switchConfirm').click()
    page.locator('#input').fill('Reload during handoff')
    page.locator('#input').press('Enter')
    page.wait_for_function('sendRequests.length === 1')
    page.evaluate("""() => {
      const handoff = {state:'running', from:'codex', to:'claude', mode:'markdown', stage:'starting',
        text:'Starting a new session in the target engine with the handoff…', startedAt:Date.now()-5000, elapsedMs:5000};
      setRunningHandoff(handoff);
      deliverStatus({sessionId:'handoff-fixture', text:handoff.text, handoff});
    }""")
    page.reload(wait_until='networkidle')
    page.wait_for_function('uiReady && context.sessionId === "handoff-fixture"')
    restored = page.locator('.handoff-progress[data-state="running"]')
    expect(restored).to_contain_text('Starting a new session in the target engine with the handoff…')
    expect(page.locator('#engineSwitch')).to_have_value('claude')
    expect(page.locator('#chat .switch-hint')).to_contain_text('Next message continues with Claude')
    assert page.evaluate('pendingSwitchFor()') == {'engine': 'claude', 'mode': 'markdown'}
    page.evaluate("""() => {
      setRunningHandoff(null);
      deliverStatus({sessionId:'handoff-fixture', text:'', handoff:{state:'completed', from:'codex', to:'claude',
        mode:'markdown', seq:12, file:'D:/handoff/reload.md', durationMs:5000}});
    }""")
    expect(page.locator('.handoff-progress[data-seq="12"]')).to_contain_text('Markdown handoff: Codex → Claude')
    assert page.evaluate('pendingSwitchFor()') is None
    assert page.evaluate('loadedEngine') == 'claude'
    expect(page.locator('#chat .switch-hint')).to_have_count(0)
    assert not errors, errors
    page.close()
    browser.close()

print('PASS: handoff starts on send, renders inline progress, survives reload and clears pending state')
