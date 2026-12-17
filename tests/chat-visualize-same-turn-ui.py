"""A card created and updated several times in one saved turn renders once."""
import ast
import json
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


repo = Path(__file__).resolve().parents[1]
fixture_source = ast.parse((repo / "tests/shared-chat-ui.py").read_text(encoding="utf-8"))
scope = {"__file__": str(repo / "tests/shared-chat-ui.py")}
for statement in fixture_source.body:
    if isinstance(statement, ast.With):
        break
    exec(compile(ast.Module(body=[statement], type_ignores=[]), "<fixture>", "exec"), scope)

card_id = "33333333-3333-4333-8333-333333333333"


def card_output(action, revision, summary):
    return json.dumps({
        "content": [{"type": "text", "text": json.dumps({
            "ok": True,
            "action": action,
            "visualize": {
                "cardId": card_id,
                "title": "Single-turn card",
                "mode": "card",
                "style": "whale",
                "summary": summary,
                "revision": revision,
            },
        })}],
        "structuredContent": None,
        "_meta": None,
    })


messages = [
    {"role": "user", "seq": 1, "text": "Build the card in one turn"},
    {
        "role": "assistant",
        "engine": "codex",
        "seq": 2,
        "userSeq": 1,
        "text": "Card built.",
        "process": [
            {
                "type": "tool",
                "title": "camellia_visualize",
                "input": {"action": "create"},
                "text": card_output("create", 1, "First revision"),
                "status": "completed",
            },
            {
                "type": "tool",
                "title": "camellia_visualize",
                "input": {"action": "update"},
                "text": card_output("update", 2, "Second revision"),
                "status": "completed",
            },
            {
                "type": "tool",
                "title": "camellia_visualize",
                "input": {"action": "update"},
                "text": card_output("update", 3, "Latest revision"),
                "status": "completed",
            },
        ],
        "outputBlocks": [{"phase": "final_answer", "text": "Card built."}],
    },
]

fixture = dict(scope["fixture"])
fixture["messages"] = messages
bridge = scope["bridge"].replace(json.dumps(scope["fixture"]), json.dumps(fixture))
bridge = bridge.replace(
    "  window.dshDesktop = {",
    "  window.visualizeRequests = [];\n  window.dshDesktop = {",
)
bridge = bridge.replace(
    "previewFile:async()=>({ok:false,error:'fixture'}),",
    "previewFile:async()=>({ok:false,error:'fixture'}),"
    "visualizeGet:async(request)=>{window.visualizeRequests.push(request);"
    'const revision=request.revision||3;'
    'const result={ok:true,card:{cardId:"' + card_id + '",title:"Single-turn card",mode:"card",'
    'style:"whale",summary:revision===1?"First revision":revision===2?"Second revision":"Latest revision",'
    'revision,html:`<div class=\\\\"revision\\\\">Revision ${revision}</div>`,state:{}}};'
    'if(revision===1)return new Promise(resolve=>{window.releaseFirstRevision=()=>resolve(result);});'
    'return result;},'
    "visualizeState:async()=>({ok:true}),",
)

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    try:
        page = browser.new_page(viewport={"width": 1100, "height": 900})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.add_init_script(bridge)
        page.goto(
            (repo / "src/renderer/chat/workbench.html").as_uri() + "?harness=codex",
            wait_until="networkidle",
        )
        page.wait_for_function("uiReady")
        page.locator('[data-sid="shared-fixture"]').click()

        expect(page.locator(".visualize-block")).to_have_count(1)
        frame = page.frame_locator(".visualize-frame")
        expect(frame.locator("body")).to_contain_text("Revision 3")
        expect(page.locator(".visualize-summary")).to_have_text("Latest revision")
        requests = page.evaluate("window.visualizeRequests")
        assert requests and requests[0].get("revision") == 1, requests
        assert requests[-1].get("revision") == 3, requests
        page.evaluate("releaseFirstRevision()")
        expect(frame.locator("body")).to_contain_text("Revision 3")
        assert page.evaluate(
            "document.querySelector('.visualize-block').dataset.visualizeRevision"
        ) == "3"
        assert not errors, errors
        print("PASS: repeated updates in one saved turn render a single card")
    finally:
        browser.close()
