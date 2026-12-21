"""Reference-style completion rows and per-turn usage, without model calls."""
import ast
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
tree = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
fixture = next(ast.literal_eval(node.value) for node in tree.body if isinstance(node, ast.Assign)
               and any(isinstance(target, ast.Name) and target.id == 'fixture' for target in node.targets))
bridge_node = next(node for node in tree.body if isinstance(node, ast.Assign)
                   and any(isinstance(target, ast.Name) and target.id == 'bridge' for target in node.targets))
fixture['messages'] = [
    {'role': 'user', 'seq': 1, 'text': '你好', 'at': 1793388600000},
    {'role': 'assistant', 'engine': 'dsh', 'seq': 2, 'at': 1793388601000,
     'text': '你好！有什么可以帮你的吗？\n\n我可以帮你处理这个工作区（`D:\\Code\\Camellia`）里的代码，比如阅读和修改文件、调试运行、查找问题；也可以做文档、表格、PPT、图表之类的任务。直接说需求就行。',
     'usage': {'input_tokens': 11861, 'output_tokens': 140, 'cache_read_input_tokens': 0, 'cache_creation_input_tokens': 0},
     'turnMetrics': {'duration_ms': 1000, 'model': 'deepseek-official/deepseek-flash'}},
]
bridge = ast.literal_eval(bridge_node.value.func.value).replace('FIXTURE', json.dumps(fixture))
bridge = bridge.replace('const fixture = ', 'const fixture = window.chatFixture = ')
bridge = bridge.replace('onConversationEvent:()=>{}', 'onConversationEvent:fn=>{window.deliverEvent=fn;}')
output = repo / 'dist/ui-preview/turn-details'
output.mkdir(parents=True, exist_ok=True)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    errors = []
    for theme, width, language in [('light', 1440, 'zh-CN'), ('dark', 960, 'en'),
                                    ('light', 390, 'zh-CN'), ('dark', 320, 'en')]:
        page = browser.new_page(viewport={'width': width, 'height': 950}, color_scheme=theme, reduced_motion='reduce')
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(bridge)
        page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex&conversation=shared-fixture', wait_until='networkidle')
        page.wait_for_function('uiReady && !loadingSession')
        assert page.evaluate('typeof window.CamelliaComposerSpeed?.composerSpeed === "function"')
        page.evaluate('language => CamelliaI18n.setLanguage(language)', language)
        turn = page.locator('#chat .turn').last
        expect(turn.locator('.turn-completion')).to_contain_text('已完成' if language == 'zh-CN' else 'Completed')
        assert turn.locator('.turn-completion').bounding_box()['y'] < turn.locator('.turn-body').bounding_box()['y']
        footer = turn.locator('.turn-actions')
        expect(footer).to_have_css('opacity', '1')
        expect(footer.locator('time')).to_have_attribute('datetime', '2026-10-30T19:30:01.000Z')
        assert footer.locator('time').inner_text().count(':') == 1
        assert footer.locator('button').first.get_attribute('class') == 'message-copy'
        trigger = footer.locator('.turn-usage-trigger')
        expect(trigger).to_contain_text('12K tok')
        tokens = page.locator('#composerTokens')
        speed = page.locator('#composerSpeedText')
        tokens.click()
        aggregate = page.locator('.composer-turn-usage-panel:popover-open')
        expect(aggregate.locator('strong')).to_have_text('12,001 tok')
        expect(tokens).to_have_attribute('aria-expanded', 'true')
        assert tokens.locator('button').count() == 0
        page.keyboard.press('Escape')
        trigger.focus()
        trigger.press('Enter')
        panel = page.locator('.turn-usage-panel:popover-open')
        expect(panel).to_be_visible()
        expect(panel.locator('strong')).to_have_text('12,001 tok')
        expect(panel.locator('dd')).to_have_text(['deepseek-official/deepseek-flash', '0%', '11,861 tok', '0 tok', '0 tok', '140 tok'])
        expect(trigger).to_have_attribute('aria-expanded', 'true')
        box = panel.bounding_box()
        assert box['x'] >= 11 and box['x'] + box['width'] <= width - 11, box
        assert box['y'] >= 11 and box['y'] + box['height'] <= 939, box
        page.keyboard.press('Escape')
        expect(panel).to_have_count(0)
        expect(trigger).to_have_attribute('aria-expanded', 'false')
        expect(trigger).to_be_focused()
        trigger.click()
        expect(panel).to_be_visible()
        page.screenshot(path=str(output / f'usage-{theme}-{width}.png'))
        page.locator('.main-header').click(position={'x': 10, 'y': 10})
        expect(panel).to_have_count(0)
        page.screenshot(path=str(output / f'transcript-{theme}-{width}.png'))

        # A live turn folds its process behind the completion row. Its usage
        # must belong to this turn rather than the preceding history record.
        page.evaluate("""() => {
          window.emit = event => deliverEvent({session_id:'shared-fixture', engine:'codex', runId:91, ...event});
          emit({type:'conversation:started',prompt:'Check the files',userSeq:3});
          emit({type:'stream_event',event:{type:'message_start'}});
          onBlockStart({type:'text',phase:'commentary',text:'Inspecting the files.'}, 0); onBlockStop(0);
          onBlockStart({type:'text',phase:'final_answer',text:'The files are ready.'}, 1); onBlockStop(1);
          emit({type:'result',subtype:'success',result:'The files are ready.',duration_ms:2345,
            turnMetrics:{duration_ms:2345,model:'recorded-model'},
            lastCallUsage:{input_tokens:100,cache_read_input_tokens:900,output_tokens:20,context_window:4096},
            usage:{input_tokens:1000,cache_read_input_tokens:7500,cache_creation_input_tokens:1500,output_tokens:2000}});
        }""")
        turn = page.locator('#chat .turn').last
        completion = turn.locator('button.completion-label')
        expect(completion).to_have_attribute('aria-expanded', 'false')
        expect(turn.locator('.execution-process')).not_to_have_attribute('open', '')
        completion.focus()
        completion.press('Enter')
        expect(completion).to_have_attribute('aria-expanded', 'true')
        expect(turn.locator('.execution-process .md')).to_have_text('Inspecting the files.')
        expect(turn.locator('.execution-process .md')).to_be_visible()
        completion.press('Space')
        expect(completion).to_have_attribute('aria-expanded', 'false')
        trigger = turn.locator('.turn-usage-trigger')
        trigger.click()
        panel = page.locator('.turn-usage-panel:popover-open')
        expect(panel.locator('strong')).to_have_text('12,000 tok')
        expect(panel.locator('dd')).to_have_text(['recorded-model', '75%', '1,000 tok', '7,500 tok', '1,500 tok', '2,000 tok'])
        assert '24%' in page.locator('#ctxRing').get_attribute('data-tip')
        # Opening a sibling dismisses the old panel, and scrolling doesn't
        # leave a floating panel disconnected from its message.
        page.keyboard.press('Escape')
        page.locator('.turn-usage-trigger').first.click()
        expect(page.locator('.turn-usage-panel:popover-open')).to_have_count(1)
        page.locator('#chatScroll').evaluate('el => el.dispatchEvent(new Event("scroll"))')
        expect(page.locator('.turn-usage-panel:popover-open')).to_have_count(0)

        # Legacy usage without cache/model facts still gets the DSH session
        # usage rows; the per-turn panel below must omit those rows instead of
        # displaying zeros or borrowing a model from the current composer.
        page.evaluate("""() => {
          delete chatFixture.messages[1].turnMetrics;
          chatFixture.messages[1].usage = {input_tokens:100,output_tokens:20};
        }""")
        page.evaluate("openHistorySession('another-session')")
        page.wait_for_function("context.sessionId === 'another-session' && !loadingSession")
        page.evaluate("openHistorySession('shared-fixture')")
        page.wait_for_function("context.sessionId === 'shared-fixture' && !loadingSession")
        tokens.click()
        expect(aggregate.locator('dd')).to_have_text(['0%', '100 tok', '0 tok', '20 tok'])
        page.keyboard.press('Escape')
        page.locator('.turn-usage-trigger').first.click()
        panel = page.locator('.turn-usage-panel:popover-open')
        expect(panel.locator('strong')).to_have_text('120 tok')
        expect(panel.locator('dd')).to_have_text(['100 tok', '20 tok'])
        page.keyboard.press('Escape')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')

        # A request total follows the reply that started the work. Native child
        # totals and later background replies update that same chip without
        # inventing a second lead or hiding the follow-up's own usage.
        page.evaluate("""() => {
          window.emit = event => deliverEvent({session_id:'shared-fixture', engine:'codex', runId:92, ...event});
          emit({type:'conversation:started',prompt:'Launch the job',userSeq:9});
          emit({type:'stream_event',event:{type:'message_start'}});
          onBlockStart({type:'text',phase:'final_answer',text:'The job is running.'}, 0); onBlockStop(0);
          emit({type:'result',subtype:'success',result:'The job is running.',userSeq:9,requestUsageLead:true,
            turnMetrics:{duration_ms:1000,model:'recorded-model'},
            usage:{input_tokens:1000,output_tokens:200,cache_read_input_tokens:9000,cache_creation_input_tokens:0},
            requestUsage:{main:{input_tokens:1000,output_tokens:200,cache_read_input_tokens:9000,cache_creation_input_tokens:0},
              background:{input_tokens:0,output_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0,turns:0},
              children:{tokens:0,tasks:0},total:10200}});
        }""")
        turn = page.locator('#chat .turn').last
        trigger = turn.locator('.turn-usage-trigger')
        expect(trigger).to_contain_text('10.2K tok')
        tokens.click()
        expect(aggregate.locator('strong')).to_have_text('10,320 tok')
        page.locator('#chatScroll').evaluate('el => el.dispatchEvent(new Event("scroll"))')
        expect(aggregate).to_be_visible()
        page.evaluate("""() => emit({type:'gui:subagent', userSeq:9, tasks:[],
          task:{id:'child-1',title:'Inspect',status:'completed',usage:60},
          requestUsage:{main:{input_tokens:1000,output_tokens:200,cache_read_input_tokens:9000,cache_creation_input_tokens:0},
            background:{input_tokens:500,output_tokens:100,cache_read_input_tokens:0,cache_creation_input_tokens:0,turns:1},
            children:{tokens:60,tasks:1},total:10860}})""")
        expect(trigger).to_contain_text('10.9K tok')
        expect(aggregate.locator('strong')).to_have_text('10,980 tok')
        page.keyboard.press('Escape')
        trigger.click()
        panel = page.locator('.turn-usage-panel:popover-open')
        expect(panel.locator('strong')).to_have_text('10,860 tok')
        zh = language == 'zh-CN'
        expect(panel.locator('dd')).to_have_text([
            'recorded-model', '85.7%', '10,200 tok', '600 tok', '60 tok',
            '1,500 tok', '9,000 tok', '0 tok', '300 tok'])
        expect(panel.locator('dt').nth(2)).to_have_text('主回复' if zh else 'Main reply')
        expect(panel.locator('dt').nth(3)).to_have_text('后台续聊 · 1' if zh else 'Background replies · 1')
        expect(panel.locator('dt').nth(4)).to_have_text('子代理 · 1' if zh else 'Subagents · 1')
        page.keyboard.press('Escape')
        page.evaluate("""() => {
          emit({type:'conversation:started', background:true, userSeq:9});
          emit({type:'stream_event',event:{type:'message_start'}});
          onBlockStart({type:'text',phase:'final_answer',text:'CI finished.'}, 0); onBlockStop(0);
          emit({type:'result',subtype:'success',result:'CI finished.',userSeq:9,requestUsageLead:false,
            usage:{input_tokens:500,output_tokens:100,cache_read_input_tokens:0,cache_creation_input_tokens:0},
            requestUsage:{main:{input_tokens:1000,output_tokens:200,cache_read_input_tokens:9000,cache_creation_input_tokens:0},
              background:{input_tokens:500,output_tokens:100,cache_read_input_tokens:0,cache_creation_input_tokens:0,turns:1},
              children:{tokens:60,tasks:1},total:10860}});
        }""")
        count = page.locator('#chat .turn').count()
        lead = page.locator('#chat .turn').nth(count - 2)
        followUp = page.locator('#chat .turn').nth(count - 1)
        expect(lead.locator('.turn-usage-trigger')).to_contain_text('10.9K tok')
        expect(followUp.locator('.turn-usage-trigger')).to_contain_text('600 tok')
        tokens.click()
        expect(aggregate.locator('strong')).to_have_text('10,980 tok')
        page.keyboard.press('Escape')

        # The authoritative session snapshot includes earlier pages and live
        # steps. A replay must never replace it with earlier progress or
        # measure how long it took the renderer to paint the backlog.
        page.evaluate("""async () => {
          window.fixtureConversation = { ...chatFixture, currentEngine:'codex',
            composerMetrics: {main:{input_tokens:980,output_tokens:90},children:{tasks:1,tokens:60},
              speedStats:{decodeMs:1500,decodeTokens:90},context:{input_tokens:800,context_window:1000}},
            live:{sessionId:'shared-fixture',engine:'codex',prompt:'Continue',userSeq:9,runId:93,
              messages:chatFixture.messages,startedAt:Date.now()-6000,eventSeq:2,events:[
                {type:'stream_event',session_id:'shared-fixture',runId:93,event:{type:'message_start'}},
                {type:'gui:usage',session_id:'shared-fixture',runId:93,
                  usage:{input_tokens:50,context_window:1000},
                  composerMetrics:{main:{input_tokens:55},speedStats:{decodeMs:100,decodeTokens:5}}}]}};
          await openHistorySession('shared-fixture');
        }""")
        expect(speed).to_have_text('60 tok/s')
        expect(page.locator('#ctxRingLabel')).to_have_text('80%')
        expect(page.locator('#ctxFill')).to_have_class('ctx-fill')
        tokens.press('Enter')
        expect(aggregate.locator('strong')).to_have_text('1,130 tok')
        page.evaluate("""() => {
          window.emit = event => deliverEvent({session_id:'shared-fixture', engine:'codex', runId:93, ...event});
          onBlockStart({type:'text',phase:'final_answer',text:'Done'}, 0); onBlockStop(0);
          const metrics = {...fixtureConversation.composerMetrics, speedStats:{decodeMs:2000,decodeTokens:160},
            main:{input_tokens:1480,output_tokens:160},context:{input_tokens:20,context_window:1000}};
          emit({type:'result',subtype:'success',userSeq:9,usage:{input_tokens:500,output_tokens:70},composerMetrics:metrics});
          fixtureConversation.composerMetrics = metrics;
          delete fixtureConversation.live;
          emit({type:'conversation:started',runId:94,prompt:'Another question',userSeq:11});
        }""")
        expect(speed).to_have_text('80 tok/s')
        speed.click()
        activity = page.locator('.composer-turn-usage-panel:popover-open')
        expect(activity).to_be_visible()
        expect(activity.locator('strong')).to_have_text('80 tok/s')
        activity_values = activity.locator('dd').all_inner_texts()
        assert activity_values[1:] == ['160 tok', '80 tok/s'], activity_values
        assert activity_values[0].replace(' ', '') in ('2s', '2秒'), activity_values[0]
        assert activity.locator('.turn-usage-note').count() == 0
        box = activity.bounding_box()
        assert box['x'] >= 11 and box['x'] + box['width'] <= width - 11, box
        assert box['y'] >= 11 and box['y'] + box['height'] <= 939, box
        page.keyboard.press('Escape')
        expect(activity).to_have_count(0)
        tokens.click()
        expect(aggregate).to_be_visible()
        expect(aggregate.locator('strong')).to_have_text('1,700 tok')
        expect(page.locator('#ctxRingLabel')).to_have_text('2%')
        page.evaluate("""() => {
          emit({type:'stream_event',event:{type:'message_start'}});
          emit({type:'stream_event',event:{type:'content_block_delta',index:0,
            delta:{type:'text_delta',text:'Answering the new turn'}}});
        }""")
        expect(speed).to_have_text('80 tok/s')
        page.keyboard.press('Escape')
        page.locator('#ctxRing').hover()
        tip_box = page.locator('.ctx-tip').bounding_box()
        assert tip_box['x'] >= 0 and tip_box['x'] + tip_box['width'] <= width, tip_box
        page.evaluate("""async () => {
          const saved = fixtureConversation;
          window.fixtureConversation = {...saved, id:'another-session',messages:[],composerMetrics:{}};
          await openHistorySession('another-session');
          window.fixtureConversation = saved;
        }""")
        expect(tokens).to_be_hidden()
        expect(speed).to_have_text('')
        expect(aggregate).to_have_count(0)
        page.evaluate("openHistorySession('shared-fixture')")
        expect(aggregate).to_have_count(0)
        expect(speed).to_have_text('80 tok/s')
        expect(tokens).to_be_visible()
        tokens.click()
        expect(aggregate.locator('strong')).to_have_text('1,700 tok')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.set_viewport_size({'width': width, 'height': 949})
        expect(aggregate).to_have_count(0)
        page.set_viewport_size({'width': width, 'height': 950})
        page.close()
    waiting = browser.new_page(viewport={'width': 1000, 'height': 800})
    waiting.on('pageerror', lambda error: errors.append(str(error)))
    waiting.add_init_script(bridge)
    waiting.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex&conversation=shared-fixture', wait_until='networkidle')
    waiting.wait_for_function('uiReady && !loadingSession')
    waiting.evaluate("""() => {
      window.emit = event => deliverEvent({session_id:'shared-fixture',engine:'codex',runId:96,...event});
      emit({type:'conversation:started',prompt:'Wait without generation',userSeq:20});
      emit({type:'stream_event',event:{type:'message_start'}});
    }""")
    expect(waiting.locator('#composerSpeed')).to_be_visible()
    expect(waiting.locator('#composerSpeedText')).to_have_text('Generating…')
    waiting.evaluate("""() => emit({type:'stream_event',event:{type:'content_block_delta',index:0,
      delta:{type:'text_delta',text:'Working'}}})""")
    expect(waiting.locator('#composerSpeed')).to_be_visible()
    expect(waiting.locator('#composerSpeedText')).to_have_text('Generating…')
    waiting.evaluate("emit({type:'gui:tool',id:'wait-tool',name:'Read',status:'in_progress',input:{}})")
    expect(waiting.locator('#composerSpeed')).to_be_visible()
    expect(waiting.locator('#composerSpeedText')).to_have_text('Generating…')
    waiting.evaluate("emit({type:'result',subtype:'success',result:'Done'})")
    expect(waiting.locator('#composerSpeed')).to_be_hidden()
    waiting.close()
    touch = browser.new_page(viewport={'width': 393, 'height': 873}, has_touch=True, is_mobile=True)
    touch.on('pageerror', lambda error: errors.append(str(error)))
    touch.add_init_script(bridge + """
      chatFixture.messages[1].lastCallUsage = {input_tokens:40,output_tokens:10,context_window:100};
      chatFixture.messages[1].turnMetrics.model = 'fixture-model';
    """)
    touch.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex&conversation=shared-fixture', wait_until='networkidle')
    touch.wait_for_function('uiReady && !loadingSession')
    touch.locator('#ctxRing').tap()
    expect(touch.locator('#contextPanel')).to_be_visible()
    expect(touch.locator('#ctxRing')).to_have_attribute('aria-expanded', 'true')
    expect(touch.locator('.ctx-tip')).to_have_count(0)
    touch.locator('#ctxRing').tap()
    expect(touch.locator('#contextPanel')).to_be_hidden()
    expect(touch.locator('#ctxRing')).to_have_attribute('aria-expanded', 'false')
    touch.locator('#composerTokens').tap()
    composer_panel = touch.locator('.composer-turn-usage-panel:popover-open')
    expect(composer_panel).to_be_visible()
    composer_box = composer_panel.bounding_box()
    assert composer_box['x'] >= 11 and composer_box['x'] + composer_box['width'] <= 393 - 11, composer_box
    assert composer_box['y'] >= 11 and composer_box['y'] + composer_box['height'] <= 873 - 11, composer_box
    touch.keyboard.press('Escape')
    expect(composer_panel).to_have_count(0)
    touch.close()
    browser.close()
    assert not errors, errors
print('PASS: completion process toggle, live/history per-turn usage, exact accounting, unknown cache fields, DSH composer stats, keyboard/light dismiss, touch context details, resize, bilingual responsive light/dark layout')
