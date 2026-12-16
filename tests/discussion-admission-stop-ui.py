"""Exercise Stop while the renderer's first send is still resolving the catalog."""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
bridge = r"""(() => {
  const ready = {available:true};
  const member = {id:'member-one',name:'Reviewer',engine:'codex',connection:'subscription',model:'test-model',accountLabel:'UI fixture',capability:{...ready}};
  const group = {id:'group-one',title:'Admission stop UI',revision:1,participants:[member],messages:[],requests:[],deliveries:[],preparing:false};
  window.calls=[]; let emit=()=>{}, resolveSend, resolveLoad;
  window.dshDesktop={
    workbenchSettings:async()=>({ok:true,language:'en',chatContentWidth:'standard'}),
    onLanguageChanged:()=>()=>{},onChatContentWidthChanged:()=>()=>{},
    onDiscussionEvent:fn=>{emit=fn;return()=>{};},switchMode:async()=>({ok:true}),
    discussion:async(action,payload)=>{
      window.calls.push(action);
      if(action==='list')return {ok:true,groups:[{id:group.id,title:group.title,members:1}]};
      if(action==='load'&&!resolveLoad)return {ok:true,group};
      if(action==='load')return new Promise(resolve=>{resolveLoad=()=>resolve({ok:true,group});});
      if(action==='catalog')return {ok:true,bindings:[]};
      if(action==='send'){
        group.preparing=true;
        emit({discussionId:group.id});
        return new Promise(resolve=>{resolveSend=payload=>{
          group.preparing=false;
          if(payload?.cancelled)return resolve({ok:false,error:'Discussion cancelled'});
          if(payload?.commit){
            group.messages.push({id:'message-one',role:'user',requestId:'request-one',text:payload.text});
            group.deliveries.push({id:'delivery-one',participantId:member.id,requestId:'request-one',status:'completed'});
          }
          emit({discussionId:group.id});resolve({ok:true,group});
        };});
      }
      if(action==='stop'){
        group.preparing=false;
        if(resolveLoad){resolveLoad();resolveLoad=null;}
        if(resolveSend){resolveSend({cancelled:true});resolveSend=null;}
        emit({discussionId:group.id});
        return {ok:true,group};
      }
      return {ok:false,error:'Unexpected fixture action: '+action};
    },
  };
  window.finishSend=()=>{if(resolveSend){resolveSend({commit:true,text:window.pendingText});resolveSend=null;}};
})();"""

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width':1200,'height':900})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/discussions/discussions.html').as_uri(), wait_until='networkidle')
    expect(page.locator('#groupTitle')).to_have_text('Admission stop UI')

    page.locator('.mention[data-mention-id="member-one"]').click()
    page.locator('#message').fill('Keep this draft')
    page.evaluate("window.pendingText='Keep this draft'")
    expect(page.locator('#stopAll')).to_be_disabled()
    page.locator('#message').press('Enter')
    expect(page.locator('#stopAll')).to_be_enabled()
    assert page.evaluate("calls.filter(x=>x==='send').length") == 1

    page.locator('#stopAll').click()
    expect(page.locator('#stopAll')).to_be_disabled()
    assert page.evaluate("calls.filter(x=>x==='stop').length") == 1
    assert page.evaluate("calls.filter(x=>x==='send').length") == 1
    expect(page.locator('#message')).to_have_value('Keep this draft')
    expect(page.locator('#messages')).not_to_contain_text('Keep this draft')

    page.locator('#message').press('Enter')
    expect(page.locator('#stopAll')).to_be_enabled()
    assert page.evaluate("calls.filter(x=>x==='send').length") == 2
    page.evaluate('finishSend()')
    expect(page.locator('#messages')).to_contain_text('Keep this draft')
    assert page.evaluate("calls.filter(x=>x==='stop').length") == 1

    assert not errors, errors
    browser.close()
print('PASS: Stop is enabled during catalog admission, cancels without committing, keeps the draft, and a later send succeeds. Synthetic backend only.')
