"""Context and operation menus share one visual contract across the desktop."""
from pathlib import Path
import re

from playwright.sync_api import expect, sync_playwright


repo = Path(__file__).resolve().parents[1]
layout_test = (repo / "tests" / "discussion-layout-ui.py").read_text(encoding="utf-8")
fixture_source = layout_test.split("\nwith sync_playwright() as p:", 1)[0]
fixture_scope = {"__file__": str(repo / "tests" / "discussion-layout-ui.py")}
exec(compile(fixture_source, "<discussion-fixture>", "exec"), fixture_scope)
bridge = fixture_scope["bridge"]


def styles(locator, properties):
    return locator.evaluate("""(node, properties) => {
      const style = getComputedStyle(node);
      return Object.fromEntries(properties.map(property => [property, style[property]]));
    }""", properties)


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    context = browser.new_context(viewport={"width": 1440, "height": 960}, color_scheme="light")
    errors = []

    normal = context.new_page()
    normal.on("pageerror", lambda error: errors.append(str(error)))
    normal.add_init_script(bridge + """
      fixtureChat.messages.forEach((message, index) => message.seq = index + 1);
      window.camelliaContextMenu = {
        platform: 'win32',
        onOpen: show => { window.showContextMenu = show; },
        finish: async (id, index) => { window.contextAction = [id, index]; },
      };
    """)
    normal.goto((repo / "src/renderer/chat/workbench.html").as_uri() + "?harness=codex", wait_until="networkidle")
    normal.wait_for_function("uiReady")
    normal.locator('[data-sid="chat-fixture"]').click()
    session = normal.locator('[data-sid="chat-fixture"]')
    session.click(button="right")
    standard = normal.locator(".dsh-pop.action-menu")
    expect(standard).to_be_visible()
    standard_menu = styles(standard, ["borderRadius", "padding", "fontSize", "boxShadow"])
    standard_row = styles(standard.locator(".pop-row").first, ["fontSize", "padding", "borderRadius", "minHeight"])
    normal.keyboard.press("Escape")

    normal.locator('#chat [data-seq="1"] .bubble').click(button="right")
    message = normal.locator(".message-context-menu")
    expect(message).to_be_visible()
    assert styles(message, list(standard_menu)) == standard_menu
    assert styles(message.locator(".pop-row").first, list(standard_row)) == standard_row
    expect(message.locator(".danger")).to_have_text("删除")
    normal.keyboard.press("Escape")

    composer = normal.locator("#input")
    composer.fill("Select this text")
    composer.evaluate("node => node.setSelectionRange(0, 6)")
    edit = normal.locator(".desktop-context-menu")
    for theme in ("light", "dark"):
        normal.evaluate("theme => document.documentElement.dataset.theme = theme", theme)
        session.click(button="right")
        primary_appearance = styles(standard, ["backgroundImage", "borderColor", "backdropFilter", "boxShadow"])
        normal.keyboard.press("Escape")
        composer.focus()
        normal.evaluate("""() => showContextMenu({ id: 1, x: innerWidth - 2, y: innerHeight - 2, items: [
          {label: '剪切', key: 'X', enabled: false}, {label: '复制', key: 'C', enabled: false},
          {label: '粘贴', key: 'V', enabled: true}, {label: '全选', key: 'A', enabled: true},
        ] })""")
        expect(edit).to_be_visible()
        assert styles(edit, list(primary_appearance)) == primary_appearance
        assert styles(edit.locator(".pop-row").first, list(standard_row)) == standard_row
        assert edit.locator("kbd").all_text_contents() == ["Ctrl+X", "Ctrl+C", "Ctrl+V", "Ctrl+A"]
        expect(edit.get_by_role("menuitem", name="剪切", exact=True)).to_be_disabled()
        expect(edit.get_by_role("menuitem", name="粘贴", exact=True)).to_be_focused()
        assert styles(edit.get_by_role("menuitem", name="粘贴", exact=True), ["outlineStyle"]) == {"outlineStyle": "none"}
        expect(edit.get_by_role("menuitem", name="全选", exact=True)).to_have_attribute("aria-keyshortcuts", "Control+A")
        box = edit.bounding_box()
        assert box["x"] >= 8 and box["x"] + box["width"] <= 1432
        assert box["y"] >= 8 and box["y"] + box["height"] <= 952
        normal.keyboard.press("ArrowUp")
        expect(edit.get_by_role("menuitem", name="全选", exact=True)).to_be_focused()
        assert styles(edit.get_by_role("menuitem", name="全选", exact=True), ["outlineStyle"]) == {"outlineStyle": "solid"}
        normal.keyboard.press("Enter")
        expect(edit).to_have_count(0)
        expect(composer).to_be_focused()
        assert normal.evaluate("contextAction") == [1, 3]
        assert composer.evaluate("node => node.value.slice(node.selectionStart, node.selectionEnd)") == "Select"

    discussion = context.new_page()
    discussion.on("pageerror", lambda error: errors.append(str(error)))
    discussion.add_init_script(bridge)
    discussion.goto((repo / "src/renderer/discussions/discussions.html").as_uri(), wait_until="networkidle")
    expect(discussion.locator("#groupTitle")).to_be_visible()
    discussion.locator(".group-item .session-more").click()
    group_menu = discussion.locator(".dsh-pop")
    expect(group_menu).to_be_visible()
    expect(group_menu).to_have_class(re.compile(r"\baction-menu\b"))
    assert styles(group_menu, list(standard_menu)) == standard_menu
    assert styles(group_menu.locator(".pop-row").first, list(standard_row)) == standard_row

    visual = context.new_page()
    visual.on("pageerror", lambda error: errors.append(str(error)))
    theme = (repo / "src/renderer/shared/ui-theme.css").read_text(encoding="utf-8")
    workbench = (repo / "src/renderer/chat/workbench.css").read_text(encoding="utf-8")
    card_css = (repo / "src/renderer/chat/visualize-card.css").read_text(encoding="utf-8")
    card_js = (repo / "src/renderer/chat/visualize-card.js").read_text(encoding="utf-8")
    visual.set_content(
        f"<style>{theme}</style><style>{workbench}</style><style>{card_css}</style>"
        '<div id="column" style="width:900px;margin:24px auto"></div>'
    )
    visual.add_script_tag(content=card_js)
    visual.evaluate("""() => {
      const html = '<!doctype html><html data-viz-presentation="slides"><style>'
        + 'html,body{height:100%;margin:0}main{height:100%;background:#eef3fb}</style>'
        + '<main><h1>Menu audit</h1></main></html>';
      window.dshDesktop = {
        visualizeGet: async ({cardId}) => ({
          ok: true,
          card: {cardId,title:'Menu audit',layoutVersion:2,html,state:{}},
        }),
        visualizeState: async () => ({ok:true}),
      };
      column.append(CamelliaVisualize.mount(
        {cardId:'menu-audit',title:'Menu audit'}, {sessionId:'menu-audit'}
      ));
    }""")
    expect(visual.locator(".visualize-block iframe")).to_be_visible()
    visual.locator(".visualize-more summary").click()
    card_menu = visual.locator(".visualize-menu")
    expect(card_menu).to_be_visible()
    expect(card_menu).to_have_class(re.compile(r"\bdsh-pop\b"))
    expect(card_menu).to_have_class(re.compile(r"\baction-menu\b"))
    assert styles(card_menu, list(standard_menu)) == standard_menu
    assert styles(card_menu.locator(".pop-row").first, list(standard_row)) == standard_row
    expect(card_menu.locator(".visualize-delete")).to_have_class(re.compile(r"\bdanger\b"))

    present_menu = visual.locator(".visualize-present-menu")
    expect(present_menu).to_have_class(re.compile(r"\bdsh-pop\b"))
    expect(present_menu).to_have_class(re.compile(r"\baction-menu\b"))
    assert styles(present_menu, list(standard_menu)) == standard_menu
    assert styles(present_menu.locator(".pop-row").first, list(standard_row)) == standard_row

    assert not errors, errors
    browser.close()

print("PASS: editor, message, session, discussion and visualization menus share one action-menu contract")
