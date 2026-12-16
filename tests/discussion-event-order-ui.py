"""Exercise terminal-answer and same-revision snapshot ordering in the real renderer."""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
bridge = r"""(() => {
  const ready = {available:true};
  const member = {id:'member-one',name:'Reviewer',engine:'codex',connection:'subscription',model:'test-model',capability:{...ready}};
  const request = {id:'request-one',text:'Question',mode:'parallel',deliveryIds:['delivery-one']};
  const group = {id:'group-one',title:'Event order UI',revision:4,eventSeq:4,
    participants:[member],messages:[{id:'user-one',role:'user',requestId:'request-one',text:'Question'}],
    requests:[request],deliveries:[{id:'delivery-one',participantId:'member-one',requestId:'request-one',
      status:'completed',partialText:'',reason:null}]};
  window.calls=[]; let emit=()=>{}; window.latestGroup=group;
  window.dshDesktop={
    workbenchSettings:async()=>({ok:true,language:'en',chatContentWidth:'standard'}),
    onLanguageChanged:()=>()=>{},onChatContentWidthChanged:()=>()=>{},onDiscussionEvent:fn=>{emit=fn;return()=>{};},
    switchMode:async()=>({ok:true}),
    discussion:async(action,payload)=>{
      window.calls.push(action);
      if(action==='list')return {ok:true,groups:[{id:group.id,title:group.title,members:1}]};
      if(action==='load')return {ok:true,group:window.latestGroup};
      if(action==='catalog')return {ok:true,bindings:[]};
      return {ok:false,error:'Unexpected fixture action: '+action};
    },
  };
  window.emitDiscussion=event=>emit({discussionId:group.id,...event});
  window.publishStatus=()=>{window.latestGroup={...group,messages:[...group.messages,{id:'assistant-one',role:'assistant',
    speakerId:'member-one',speakerName:'Reviewer',text:'Final answer',deliveryId:'delivery-one',requestId:'request-one'}],
    deliveries:[{...group.deliveries[0],status:'completed',partialText:''}]};emit({discussionId:group.id,type:'phase',eventSeq:5,summary:null});};
  window.publishStaleSnapshot=()=>{window.latestGroup={...group,revision:4,eventSeq:3,deliveries:[{...group.deliveries[0],status:'completed'}]};
    emit({discussionId:group.id,type:'phase',eventSeq:5,summary:null});};
  window.staleEventCount=0;
  window.trackStale=()=>{emit({discussionId:group.id,type:'phase',eventSeq:5,summary:null});};
})();"""

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width':1200,'height':900})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/discussions/discussions.html').as_uri(), wait_until='networkidle')
    expect(page.locator('#groupTitle')).to_have_text('Event order UI')
    baseline = page.evaluate("calls.filter(x=>x==='load').length")

    page.evaluate("emitDiscussion({type:'answer',deliveryId:'delivery-one',text:'STALE PARTIAL',eventSeq:6})")
    expect(page.locator('#messages')).not_to_contain_text('STALE PARTIAL')
    assert page.evaluate("calls.filter(x=>x==='load').length") == baseline

    page.evaluate('publishStatus()')
    expect(page.locator('#messages')).to_contain_text('Final answer')
    assert page.evaluate("calls.filter(x=>x==='load').length") == baseline + 1
    page.evaluate("emitDiscussion({type:'answer',deliveryId:'delivery-one',text:'LATE PARTIAL',eventSeq:7})")
    page.wait_for_timeout(120)
    expect(page.locator('#messages')).not_to_contain_text('LATE PARTIAL')
    assert page.evaluate("calls.filter(x=>x==='load').length") == baseline + 1

    page.evaluate('publishStaleSnapshot()')
    page.wait_for_timeout(120)
    expect(page.locator('#messages')).to_contain_text('Final answer')
    expect(page.locator('#messages')).not_to_contain_text('STALE PARTIAL')

    assert not errors, errors
    browser.close()
print('PASS: terminal answers ignore late deltas and same-revision older snapshots cannot erase newer state. Synthetic backend only.')
