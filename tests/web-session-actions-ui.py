"""Website session actions use the official menus and confirmation controls."""
import json
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
scripts = json.loads(subprocess.check_output([
    'node', '-e',
    "const providers=require('./src/shared/web-providers').PROVIDERS;"
    "const {sessionActionScript}=require('./src/shared/web-layout-runtime');"
    "const build=(provider,action,value='',autoConfirm=true,batch=false)=>sessionActionScript(providers[provider],"
    "{sessionId:'session-1',action,value,autoConfirm,batch});"
    "process.stdout.write(JSON.stringify({"
    "deepseek:{rename:build('deepseek','rename','Renamed by Camellia'),"
    "delete:build('deepseek','delete'),"
    "deleteNative:build('deepseek','delete','',false),pin:build('deepseek','pin'),"
    "batchDelete:build('deepseek','delete','',true,true)},"
    "kimi:{share:build('kimi','share'),pin:build('kimi','pin'),"
    "batchDelete:build('kimi','delete','',true,true)},"
    "doubao:{batchDelete:build('doubao','delete','',true,true)},"
    "qwen:{batchDelete:build('qwen','delete','',true,true),"
    "batchDeleteSecond:build('qwen','delete','',true,true)},"
    "yuanbao:{batchDeleteSecond:build('yuanbao','delete','',true,true)}"
    "}));",
], cwd=repo, text=True, encoding='utf-8'))

deepseek_fixture = """
<!doctype html><html><body>
  <div id="history">
    <a href="https://chat.deepseek.com/a/chat/s/session-1" id="conversation">
      <span>Original title</span>
      <div role="button" id="more">...</div>
    </a>
  </div>
  <div id="menu" role="menu" hidden>
    <button role="menuitem" data-action="rename">重命名</button>
    <button role="menuitem" data-action="pin">置顶</button>
    <button role="menuitem" data-action="share">分享</button>
    <button role="menuitem" data-action="delete">删除</button>
  </div>
  <div id="renameDialog" role="dialog" hidden>
    <input id="renameInput">
    <button id="saveRename">保存</button>
  </div>
  <div id="deleteDialog" role="dialog" hidden>
    <button id="confirmDelete">删除该对话</button>
  </div>
  <script>
    window.actions = [];
    const menu = document.querySelector('#menu');
    const nameDialog = document.querySelector('#renameDialog');
    const deleteDialog = document.querySelector('#deleteDialog');
    document.querySelector('#more').addEventListener('click', event => {
      event.preventDefault(); event.stopPropagation();
      menu.hidden = false;
    });
    menu.addEventListener('click', event => {
      const button = event.target.closest('[data-action]');
      if (!button) return;
      window.actions.push(button.dataset.action);
      menu.hidden = true;
      if (button.dataset.action === 'rename') {
        nameDialog.hidden = false;
        document.querySelector('#renameInput').focus();
      } else if (button.dataset.action === 'delete') {
        deleteDialog.hidden = false;
      }
    });
    document.querySelector('#saveRename').addEventListener('click', () => {
      window.renamed = document.querySelector('#renameInput').value;
      nameDialog.hidden = true;
    });
    document.querySelector('#confirmDelete').addEventListener('click', () => {
      window.deleted = true;
      deleteDialog.hidden = true;
      document.querySelector('#conversation').remove();
    });
  </script>
</body></html>
"""

kimi_fixture = """
<!doctype html><html><body>
  <div class="next-sidebar-history-item">
    <a class="next-sidebar-history-item__link" href="https://www.kimi.com/chat/session-1">
      <span class="next-sidebar-history-item__title">Original title</span>
    </a>
    <button class="next-sidebar-history-item__more" id="kimiMore">...</button>
  </div>
  <div id="menu" role="menu" hidden>
    <button role="menuitem" data-action="rename">重命名</button>
    <button role="menuitem" data-action="pin">置顶</button>
    <button role="menuitem" data-action="share">分享</button>
    <button role="menuitem" data-action="delete">删除</button>
  </div>
  <script>
    window.actions = [];
    const menu = document.querySelector('#menu');
    document.querySelector('#kimiMore').addEventListener('click', () => { menu.hidden = false; });
    menu.addEventListener('click', event => {
      const button = event.target.closest('[data-action]');
      if (!button) return;
      window.actions.push(button.dataset.action);
      menu.hidden = true;
    });
  </script>
</body></html>
"""

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)

    page = browser.new_page()
    page.set_content(deepseek_fixture)
    renamed = page.evaluate(scripts['deepseek']['rename'])
    assert renamed == {'ok': True, 'action': 'rename'}, renamed
    assert page.evaluate('window.renamed') == 'Renamed by Camellia'

    page.close()
    page = browser.new_page()
    page.set_content(deepseek_fixture)
    deleted = page.evaluate(scripts['deepseek']['delete'])
    assert page.evaluate('window.deleted') is True
    assert page.locator('#history a').count() == 0
    assert deleted == {'ok': True, 'action': 'delete', 'confirmed': True}, deleted

    page.close()
    page = browser.new_page()
    page.set_content(deepseek_fixture)
    page.evaluate("""() => setTimeout(() => {
      document.querySelector('#confirmDelete').click();
    }, 200)""")
    native_delete = page.evaluate(scripts['deepseek']['deleteNative'])
    assert native_delete == {'ok': True, 'action': 'delete', 'confirmed': True}, native_delete
    assert page.evaluate('window.deleted') is True

    page.close()
    page = browser.new_page()
    page.set_content(deepseek_fixture)
    page.evaluate("""() => setTimeout(() => {
      document.querySelector('#deleteDialog').hidden = true;
    }, 200)""")
    cancelled_delete = page.evaluate(scripts['deepseek']['deleteNative'])
    assert cancelled_delete == {'ok': True, 'action': 'delete', 'confirmed': False}, cancelled_delete
    assert page.evaluate('window.deleted') is None
    expect(page.locator('#history a')).to_have_count(1)

    page.close()
    page = browser.new_page()
    page.set_content(deepseek_fixture)
    pinned = page.evaluate(scripts['deepseek']['pin'])
    assert pinned == {'ok': True, 'action': 'pin'}, pinned
    assert page.evaluate('window.actions') == ['pin']

    page.close()
    page = browser.new_page()
    page.set_content(deepseek_fixture)
    batch_deleted = page.evaluate(scripts['deepseek']['batchDelete'])
    assert batch_deleted == {'ok': True, 'action': 'delete', 'confirmed': True}, batch_deleted
    assert page.evaluate("document.querySelector('#menu').hidden") is True

    page.close()
    page = browser.new_page()
    page.set_content(kimi_fixture)
    shared = page.evaluate(scripts['kimi']['share'])
    assert shared == {'ok': True, 'action': 'share'}, shared
    assert page.evaluate('window.actions') == ['share']

    page.close()
    page = browser.new_page()
    page.set_content(kimi_fixture)
    kimi_batch = page.evaluate(scripts['kimi']['batchDelete'])
    assert kimi_batch['ok'] is True, kimi_batch
    assert page.evaluate("document.querySelector('#menu').hidden") is True

    page.close()
    page = browser.new_page()
    page.set_content("""
      <!doctype html><html><body>
        <div id="sidebar">
          <a href="https://www.doubao.com/chat/38400000000000001">
            <div data-testid="conversation-list-v2-item" data-conversation-id="38400000000000001">
              <span>Conversation</span>
              <div data-sidebar-item-actions>
                <button aria-label="更多">...</button>
              </div>
            </div>
          </a>
        </div>
        <div id="menu" role="menu" hidden>
          <button role="menuitem">删除对话</button>
        </div>
        <script>
          const menu = document.querySelector('#menu');
          document.querySelector('button[aria-label="更多"]').addEventListener('click', () => { menu.hidden = false; });
          menu.addEventListener('click', () => { menu.hidden = true; });
        </script>
      </body></html>
    """)
    doubao_batch = page.evaluate(json.loads(subprocess.check_output([
        'node', '-e',
        "const p=require('./src/shared/web-providers').PROVIDERS.doubao;"
        "const {sessionActionScript}=require('./src/shared/web-layout-runtime');"
        "process.stdout.write(JSON.stringify(sessionActionScript(p,"
        "{sessionId:'38400000000000001',action:'delete',autoConfirm:true,batch:true})));",
    ], cwd=repo, text=True, encoding='utf-8')))
    assert doubao_batch['ok'] is True, doubao_batch
    assert page.evaluate("document.querySelector('#menu').hidden") is True

    page.close()
    page = browser.new_page()
    page.set_content("""
      <!doctype html><html><body>
        <div id="model-menu" class="qwen-chat-v2-dropdown-menu">
          <button role="menuitem">Delete model</button>
        </div>
        <a href="https://www.qianwen.com/chat/session-1" id="qwenConversation">
          <span>Conversation</span>
          <button aria-label="更多" id="qwenMore">...</button>
        </a>
        <div id="menu" class="ant-dropdown-menu" role="menu" hidden>
          <button role="menuitem">删除</button>
        </div>
        <script>
          const menu = document.querySelector('#menu');
          document.querySelector('#qwenMore').addEventListener('click', () => { menu.hidden = false; });
          menu.addEventListener('click', () => { menu.hidden = true; });
        </script>
      </body></html>
    """)
    qwen_batch = page.evaluate(scripts['qwen']['batchDelete'])
    assert qwen_batch['ok'] is True, qwen_batch
    assert page.evaluate("document.querySelector('#menu').hidden") is True
    assert page.evaluate("document.querySelector('#model-menu button').textContent") == 'Delete model'

    page.close()
    page = browser.new_page()
    page.set_content("""
      <!doctype html><html><body>
        <div id="sidebar">
          <a href="https://yuanbao.tencent.com/chat/agent-a/conversation-1">
            <div class="yb-recent-conv-list__item" data-conversation-id="agent-a/conversation-1">
              <span>Conversation</span>
              <button aria-label="更多">...</button>
            </div>
          </a>
        </div>
        <div id="menu" role="menu" hidden>
          <button role="menuitem">删除</button>
        </div>
        <script>
          const menu = document.querySelector('#menu');
          document.querySelector('button[aria-label="更多"]').addEventListener('click', () => { menu.hidden = false; });
          menu.addEventListener('click', () => { menu.hidden = true; });
        </script>
      </body></html>
    """)
    yuanbao_batch = page.evaluate(json.loads(subprocess.check_output([
        'node', '-e',
        "const p=require('./src/shared/web-providers').PROVIDERS.yuanbao;"
        "const {sessionActionScript}=require('./src/shared/web-layout-runtime');"
        "process.stdout.write(JSON.stringify(sessionActionScript(p,"
        "{sessionId:'agent-a/conversation-1',action:'delete',autoConfirm:true,batch:true})));",
    ], cwd=repo, text=True, encoding='utf-8')))
    assert yuanbao_batch['ok'] is True, yuanbao_batch
    assert page.evaluate("document.querySelector('#menu').hidden") is True

    page.close()
    page = browser.new_page()
    page.set_content(deepseek_fixture)
    page.evaluate("window.actions = []; document.querySelector('#more').click()")
    expect(page.locator('#menu')).to_be_visible()
    expect(page.locator('#menu [data-action=rename]')).to_be_visible()
    expect(page.locator('#menu [data-action=pin]')).to_be_visible()
    expect(page.locator('#menu [data-action=share]')).to_be_visible()
    expect(page.locator('#menu [data-action=delete]')).to_be_visible()

    browser.close()
print('PASS: website menus drive rename, pin, share and delete actions')
