"""Exercise automatic/member verification, cancellation, errors and readiness in the real renderer. No model calls."""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
bridge = r"""(() => {
  const pending = {available:false,canVerify:true,detail:'Verify this connection once with two short messages. This uses model quota.'};
  const member = {id:'member-one',name:'Reviewer',engine:'codex',connection:'subscription',model:'test-model',accountLabel:'UI fixture',capability:{...pending}};
  const group = {id:'group-one',title:'Verification UI',revision:1,participants:[member],messages:[],requests:[],deliveries:[]};
  const binding = {id:'binding-one',label:'Test model',accountLabel:'UI fixture',binding:{engine:'codex',connection:'subscription',model:'test-model'},capability:{...pending}};
  const names = ['Ollama Cloud', 'nVidia', 'DeepSeek', 'MiMo', 'QClaw'];
  const apiBindings = ['claude','codex','dsh','kimi','antigravity','grok'].flatMap(engine=>names.map((name,i)=>({
    id:engine+'-provider-'+i,providerId:'provider-'+i,providerLabel:name,label:'shared-model',accountLabel:name+' · Test account',
    binding:{engine,connection:'api',model:'shared-model'},capability:{available:true},
  })));
  const subscriptions = ['antigravity','kimi','grok'].map(engine=>({id:engine+'-subscription',label:engine+' test',accountLabel:'Subscription account',
    binding:{engine,connection:'subscription',model:engine+'-test'},capability:{...pending,supported:true}}));
  window.calls=[]; window.verificationOutcome='pending'; let resolveCheck, emit=()=>{};
  window.finishAutomaticVerification=(error='')=>{
    const queued=group.deliveries.filter(d=>d.status==='queued');
    const targets=queued.map(d=>group.participants.find(p=>p.id===d.participantId)).filter(Boolean);
    for(const target of targets){
      target.verifying=false; target.verificationError=error || null;
      target.capability=error ? {...pending} : {available:true};
    }
    if(error) for(const delivery of queued){delivery.status='failed';delivery.reason='unverified-connection';}
    else for(const delivery of queued){
      delivery.status='completed';
      group.messages.push({id:'reply-'+delivery.id,role:'assistant',speakerId:delivery.participantId,
        speakerName:targets.find(p=>p.id===delivery.participantId)?.name || '',text:'[UI fixture] Answer received.',deliveryId:delivery.id});
    }
    group.verifying=false; group.revision++; emit({discussionId:group.id});
  };
  window.resetConnection=()=>{member.capability={...pending};};
  window.failRuntime=detail=>{
    member.capability=binding.capability={available:false,canVerify:false,supported:false,detail};
    emit({discussionId:group.id});
  };
  window.finishVerification=()=>{member.capability={available:true};binding.capability={available:true};resolveCheck({ok:true,group,bindings:[binding]});};
  window.dshDesktop={
    workbenchSettings:async()=>({ok:true,language:'zh-CN',chatContentWidth:'standard'}),
    onLanguageChanged:()=>()=>{},onChatContentWidthChanged:()=>()=>{},onDiscussionEvent:fn=>{emit=fn;return()=>{};},switchMode:async()=>({ok:true}),
    discussion:async(action,payload)=>{
      window.calls.push(action);
      if(action==='list')return {ok:true,groups:[{id:group.id,title:group.title,members:1}]};
      if(action==='load')return {ok:true,group};
      if(action==='catalog')return {ok:true,bindings:[binding,...subscriptions,...apiBindings]};
      if(action==='add-member'){
        window.addedBinding=payload.bindingId;
        group.participants.push({...member,id:'automatic-member',name:payload.name,capability:{...pending},verifying:false});
        group.revision++;
        return {ok:true,group};
      }
      if(action==='send'){
        group.revision++;
        group.messages.push({id:'user-'+group.revision,role:'user',requestId:payload.requestId,text:payload.text});
        const targets=(payload.participantIds||[]).map(id=>group.participants.find(p=>p.id===id)).filter(Boolean);
        const unverified=targets.filter(p=>!p.capability?.available);
        for(const target of targets) group.deliveries.push({id:'delivery-'+group.revision+'-'+target.id,
          participantId:target.id,requestId:payload.requestId,status:unverified.length?'queued':'completed',
          blockedReason:unverified.length?'verifying':null});
        if(unverified.length){group.verifying=true;for(const target of unverified)target.verifying=true;}
        emit({discussionId:group.id});return {ok:true,group};
      }
      if(action==='stop'){
        group.verifying=false;group.preparing=false;
        for(const delivery of group.deliveries)if(delivery.status==='queued')delivery.status='cancelled';
        for(const participant of group.participants)participant.verifying=false;
        emit({discussionId:group.id});return {ok:true,group};
      }
      if(action==='verify-binding'||action==='verify-member'){
        if(window.verificationOutcome==='fail')return {ok:false,error:'Selected account quota is exhausted.'};
        return new Promise(resolve=>{resolveCheck=resolve;});
      }
      if(action==='cancel-verification'){resolveCheck({ok:false,error:'Discussion cancelled'});return {ok:true};}
      if(action==='cancel-member-verification'){
        if(resolveCheck)resolveCheck({ok:false,error:'Discussion cancelled'});
        group.verifying=false;
        for(const participant of group.participants)if(participant.id===payload.participantId)participant.verifying=false;
        for(const delivery of group.deliveries)if(delivery.participantId===payload.participantId&&delivery.status==='queued'){
          delivery.status='failed';delivery.reason='unverified-connection';
        }
        emit({discussionId:group.id});return {ok:true,group};
      }
      return {ok:false,error:'Unexpected fixture action: '+action};
    },
  };
})();"""

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 1200, 'height': 900})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/discussions/discussions.html').as_uri(), wait_until='networkidle')
    expect(page.locator('#groupTitle')).to_have_text('Verification UI')
    page.locator('#membersToggle').click()
    members = page.locator('#membersPanel')
    expect(members).to_contain_text('会消耗少量模型用量')
    members.get_by_role('button', name='验证连接', exact=True).click()
    members.get_by_role('button', name='取消验证', exact=True).click()
    expect(members).to_contain_text('已取消讨论请求')
    assert page.evaluate("calls.filter(x=>x==='verify-member').length") == 1
    page.evaluate("verificationOutcome='fail'")
    members.get_by_role('button', name='验证连接', exact=True).click()
    expect(members).to_contain_text('Selected account quota is exhausted.')
    page.evaluate("verificationOutcome='pending'")
    members.locator('[data-close="membersPanel"]').click()
    page.locator('#addMember').click()
    dialog = page.locator('#memberDialog')
    expect(page.locator('#verifyBinding')).to_be_visible()
    page.locator('#verifyBinding').click()
    expect(page.locator('#binding')).to_be_disabled()
    expect(page.locator('#saveMember')).to_be_disabled()
    expect(page.locator('#verifyBinding')).to_have_text('取消验证')
    page.locator('#verifyBinding').click()
    expect(page.locator('#bindingStatus')).to_have_text('已取消讨论请求')
    expect(page.locator('#binding')).to_be_enabled()
    page.locator('#verifyBinding').click()
    page.evaluate('finishVerification()')
    expect(page.locator('#bindingStatus')).to_have_text('可用于讨论。')
    expect(page.locator('#verifyBinding')).to_be_hidden()
    dialog.locator('[data-close="memberDialog"]').click()
    page.locator('#membersToggle').click()
    expect(members).to_contain_text('就绪')
    members.locator('[data-close="membersPanel"]').click()
    page.evaluate('resetConnection()')
    page.locator('.mention').click()
    page.locator('#message').fill('保留我的问题')
    expect(page.locator('#sendHint')).to_contain_text('发送后自动检查')
    page.locator('#message').press('Enter')
    expect(page.locator('#message')).to_have_value('')
    expect(page.locator('#messages')).to_contain_text('保留我的问题')
    expect(page.locator('#sendHint')).to_contain_text('正在后台验证所选连接')
    expect(page.locator('#connectionNotice')).to_contain_text('正在验证成员连接')
    expect(page.locator('#stopAll')).to_be_enabled()
    assert page.evaluate("calls.filter(x=>x==='send').length") == 1
    page.evaluate('finishAutomaticVerification()')
    expect(page.locator('#messages')).to_contain_text('[UI fixture] Answer received.')
    assert page.evaluate("calls.filter(x=>x==='send').length") == 1
    page.locator('#addMember').click()
    expect(page.locator('#providerField')).to_be_hidden()
    page.locator('#connection').select_option('api')
    expect(page.locator('#provider')).to_be_visible()
    expect(page.locator('#provider option')).to_have_text(['所有已启用供应商','Ollama Cloud','nVidia','DeepSeek','MiMo','QClaw'])
    expect(page.locator('#binding option')).to_have_count(5)
    expect(page.locator('#bindingLabel')).to_have_text('模型与供应商')
    expect(page.locator('#binding option')).to_have_text(['shared-model · '+name for name in ['Ollama Cloud','nVidia','DeepSeek','MiMo','QClaw']])
    for index in range(5):
        page.locator('#provider').select_option(f'provider-{index}')
        expect(page.locator('#binding option')).to_have_count(1)
        expect(page.locator('#binding')).to_have_value(f'codex-provider-{index}')
    page.locator('#provider').select_option('provider-2')
    expect(page.locator('#engine option')).to_have_text(['Claude Code','Codex CLI','DeepSeek Harness','Kimi Code','Antigravity','Grok Build'])
    for engine in ['claude','codex','dsh','kimi','antigravity','grok']:
        page.locator('#engine').select_option(engine)
        expect(page.locator('#binding')).to_have_value(f'{engine}-provider-2')
        expect(page.locator('#saveMember')).to_be_enabled()
    page.locator('#engine').select_option('antigravity')
    expect(page.locator('#binding')).to_have_value('antigravity-provider-2')
    page.locator('#refreshModels').click()
    expect(page.locator('#provider')).to_have_value('provider-2')
    expect(page.locator('#binding')).to_have_value('antigravity-provider-2')
    preview = repo / 'dist/ui-preview'
    preview.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(preview / 'discussion-api-provider.png'), animations='disabled')
    page.set_viewport_size({'width':390,'height':844})
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    expect(page.locator('#provider')).to_be_visible()
    page.screenshot(path=str(preview / 'discussion-api-provider-narrow.png'), animations='disabled')
    page.locator('#saveMember').click()
    assert page.evaluate('addedBinding') == 'antigravity-provider-2'
    page.locator('#addMember').click()
    page.locator('#connection').select_option('subscription')
    expect(page.locator('#providerField')).to_be_hidden()
    expect(page.locator('#bindingLabel')).to_have_text('模型与账号')
    expect(page.locator('#binding')).to_have_value('antigravity-subscription')
    expect(page.locator('#saveMember')).to_be_enabled()
    page.locator('#engine').select_option('kimi')
    expect(page.locator('#binding')).to_have_value('kimi-subscription')
    expect(page.locator('#saveMember')).to_be_enabled()
    page.locator('#engine').select_option('claude')
    expect(page.locator('#connection')).to_have_value('api')
    expect(page.locator('#binding')).to_have_value('claude-provider-2')
    page.close()
    for detail, expected in [
        ('No harness runtime was found. Install it or set its executable path in Settings, then refresh models.', '未找到此 Harness 的运行时'),
        ('The installed harness runtime version is not supported for discussions. Update Camellia or select a supported executable in Settings, then refresh models.', '已安装此 Harness 的运行时，但当前讨论功能尚不支持其版本'),
    ]:
        page = browser.new_page(viewport={'width':1200,'height':900})
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(bridge)
        page.goto((repo / 'src/renderer/discussions/discussions.html').as_uri(), wait_until='networkidle')
        page.evaluate('failRuntime', detail)
        page.locator('#membersToggle').click()
        expect(page.locator('#membersPanel')).to_contain_text(expected)
        expect(page.locator('#membersPanel').get_by_role('button', name='验证连接', exact=True)).not_to_be_visible()
        page.locator('#membersPanel [data-close="membersPanel"]').click()
        page.locator('#addMember').click()
        expect(page.locator('#bindingStatus')).to_contain_text(expected)
        expect(page.locator('#saveMember')).to_be_disabled()
        expect(page.locator('#verifyBinding')).to_be_hidden()
        assert page.evaluate("calls.filter(x=>x==='verify-member'||x==='verify-binding'||x==='add-member').length") == 0
        page.close()
    for outcome in ['success', 'failed', 'cancelled', 'runtime-changed']:
        page = browser.new_page(viewport={'width':1200,'height':900})
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(bridge)
        page.goto((repo / 'src/renderer/discussions/discussions.html').as_uri(), wait_until='networkidle')
        page.locator('#addMember').click()
        expect(page.locator('#bindingStatus')).to_contain_text('现在即可添加成员')
        page.locator('#memberName').fill('Automatic reviewer')
        page.locator('#saveMember').click()
        expect(page.locator('#memberDialog')).not_to_be_visible()
        assert page.evaluate("calls.filter(x=>x==='verify-member'||x==='verify-binding'||x==='send').length") == 0
        page.locator('.mention[data-mention-id="automatic-member"]').click()
        page.locator('#message').fill('Keep this sent message during verification')
        expect(page.locator('#sendHint')).to_contain_text('发送后自动检查')
        page.locator('#message').press('Enter')
        expect(page.locator('#message')).to_have_value('')
        expect(page.locator('#messages')).to_contain_text('Keep this sent message during verification')
        expect(page.locator('#sendHint')).to_contain_text('正在后台验证所选连接')
        expect(page.locator('#connectionNotice')).to_contain_text('正在验证成员连接')
        delivery = page.locator('.message.pending').first
        expect(delivery.locator('.response-status')).to_have_text('· 等待连接检查')
        expect(delivery.locator('.run-status')).to_have_count(0)
        assert page.evaluate("calls.filter(x=>x==='send').length") == 1
        page.locator('#membersToggle').click()
        card = page.locator('.member-card[data-member-id="automatic-member"]')
        expect(card.locator('.member-state')).to_have_text('正在验证连接…')
        expect(card.get_by_role('button', name='取消验证', exact=True)).to_be_visible()
        if outcome == 'cancelled':
            card.get_by_role('button', name='取消验证', exact=True).click()
            expect(card.locator('.member-state')).to_have_text('连接待验证')
            expect(page.locator('#messages')).not_to_contain_text('[UI fixture] Answer received.')
        elif outcome in ['failed', 'runtime-changed']:
            error = 'The harness runtime changed during verification. Refresh models and try again.' if outcome == 'runtime-changed' else 'Selected account quota is exhausted.'
            page.evaluate('finishAutomaticVerification', error)
            expect(card.locator('.member-state')).to_have_text('连接验证失败')
            expect(card).to_contain_text('验证期间 Harness 运行时发生变化' if outcome == 'runtime-changed' else error)
            expect(card.get_by_role('button', name='验证连接', exact=True)).to_be_visible()
            expect(page.locator('#messages')).not_to_contain_text('[UI fixture] Answer received.')
        else:
            page.evaluate('finishAutomaticVerification()')
            expect(card.locator('.member-state')).to_have_text('就绪')
            expect(card.get_by_role('button', name='验证连接', exact=True)).not_to_be_visible()
            expect(page.locator('#messages')).to_contain_text('[UI fixture] Answer received.')
        expect(page.locator('#message')).to_have_value('')
        expect(page.locator('#messages')).to_contain_text('Keep this sent message during verification')
        assert page.evaluate("calls.filter(x=>x==='add-member').length") == 1
        assert page.evaluate("calls.filter(x=>x==='verify-member'||x==='verify-binding').length") == 0
        page.close()
    assert not errors, errors
    browser.close()
print('PASS: add-member is local; first send commits immediately and verifies in the background; success, failure and stop preserve the message; manual verification; six harnesses, five API providers, three subscription paths and narrow layout. Synthetic backend only.')
