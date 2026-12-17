"""A card revision stays with the reply that delivered it."""
import ast
import json
import re
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


repo = Path(__file__).resolve().parents[1]
fixture_source = ast.parse((repo / "tests/shared-chat-ui.py").read_text(encoding="utf-8"))
scope = {"__file__": str(repo / "tests/shared-chat-ui.py")}
for statement in fixture_source.body:
    if isinstance(statement, ast.With):
        break
    exec(compile(ast.Module(body=[statement], type_ignores=[]), "<fixture>", "exec"), scope)

card_id = "22222222-2222-4222-8222-222222222222"


def card_output(action, revision, summary):
    return json.dumps({
        "content": [{"type": "text", "text": json.dumps({
            "ok": True,
            "action": action,
            "visualize": {
                "cardId": card_id,
                "title": "Mutable card",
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
    {"role": "user", "seq": 1, "text": "Create the card"},
    {
        "role": "assistant",
        "engine": "codex",
        "seq": 2,
        "userSeq": 1,
        "text": "Card created.",
        "process": [{
            "type": "tool",
            "title": "camellia_visualize",
            "input": {"action": "create"},
            "text": card_output("create", 1, "First revision"),
            "status": "completed",
        }],
        "outputBlocks": [{"phase": "final_answer", "text": "Card created."}],
    },
    {"role": "user", "seq": 3, "text": "Update the card"},
    {
        "role": "assistant",
        "engine": "codex",
        "seq": 4,
        "userSeq": 3,
        "text": "Card updated.",
        "process": [{
            "type": "tool",
            "title": "camellia_visualize",
            "input": {"action": "update"},
            "text": card_output("update", 3, "Latest revision"),
            "status": "completed",
        }],
        "outputBlocks": [{"phase": "final_answer", "text": "Card updated."}],
    },
]

fixture = dict(scope["fixture"])
fixture["messages"] = messages
bridge = scope["bridge"].replace(json.dumps(scope["fixture"]), json.dumps(fixture))
bridge += r"""(() => {
  const command = window.dshDesktop.conversationCommand;
  let nextRunId = 9, nextUserSeq = 5;
  window.dshDesktop.conversationCommand = async request => {
    if (request.action === 'send') {
      const runId = nextRunId++;
      const userSeq = nextUserSeq;
      nextUserSeq += 2;
      return {ok:true, sessionId:'shared-fixture', runId, userSeq};
    }
    return command(request);
  };
  window.dshDesktop.onConversationEvent = fn => { window.deliver = fn; return () => {}; };
  const cardId = 'CARD_ID';
  const cardMetadata = {cardId, title:'Mutable card', mode:'card', style:'whale', layoutVersion:2};
  window.visualizeRequests = [];
  window.latestCardRevision = 3;
  window.dshDesktop.visualizeGet = async request => {
    visualizeRequests.push(request);
    const revision = request.revision || latestCardRevision;
    return {ok:true, card:{...cardMetadata, revision, historical:revision < latestCardRevision,
      summary:revision === 1 ? 'First revision' : 'Latest revision',
      html:`<div style="width:340px" class="revision">Revision ${revision}</div>`,state:{value:42}}};
  };
  window.dshDesktop.visualizeState = async () => ({ok:true});
  window.dshDesktop.visualizeList = async () => ({ok:true, cards:[{...cardMetadata, revision:latestCardRevision}]});
  window.dshDesktop.visualizeRemove = async request => {
    window.removedCard = request;
    return {ok:true};
  };
})();""".replace("CARD_ID", card_id)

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

        turns = page.locator("#chat > .turn")
        first = turns.nth(0).locator(".visualize-block")
        second = turns.nth(1).locator(".visualize-block")
        expect(page.locator(".visualize-block")).to_have_count(2)
        expect(first.locator(".visualize-version")).to_have_text("v1")
        expect(second.locator(".visualize-version")).to_have_text("v3")
        expect(first.frame_locator("iframe").locator(".revision")).to_have_text("Revision 1")
        expect(second.frame_locator("iframe").locator(".revision")).to_have_text("Revision 3")
        assert page.evaluate("visualizeRequests.map(request => request.revision)") == [1, 3]
        assert first.evaluate("(block) => block.getVisualizeState()") == {}
        assert second.evaluate("(block) => block.getVisualizeState()") == {"value": 42}

        page.locator("#cardSearchToggle").click()
        page.locator(".card-finder-row").first.click()
        expect(second).to_have_class(re.compile(r"\bis-revealed\b"))

        page.locator("#input").fill("Update once more")
        page.locator("#send").click()
        page.evaluate("window.latestCardRevision = 4")

        def deliver_reply(run_id, user_seq, output, answer):
            events = [
                {"type": "gui:tool", "id": f"call_card_{run_id}", "name": "camellia_visualize",
                 "status": "completed", "output": output, "eventSeq": 1},
                {"type": "assistant", "message": {"id": f"msg-{run_id}", "content": [
                    {"type": "text", "text": answer, "phase": "final_answer"}]}, "eventSeq": 2},
                {"type": "result", "subtype": "success", "result": answer,
                 "usage": {"input_tokens": 10, "output_tokens": 2}, "userSeq": user_seq, "eventSeq": 3},
            ]
            for event in events:
                page.evaluate("event => window.deliver(event)",
                              event | {"session_id": "shared-fixture", "runId": run_id})

        deliver_reply(9, 5, card_output("publish", 4, "Fourth revision"), "Fourth reply.")
        expect(turns.last).to_contain_text("Fourth reply.")
        newest = turns.nth(2).locator(".visualize-block")
        expect(newest.frame_locator("iframe").locator(".revision")).to_have_text("Revision 4")
        expect(first.frame_locator("iframe").locator(".revision")).to_have_text("Revision 1")
        expect(second.frame_locator("iframe").locator(".revision")).to_have_text("Revision 3")
        assert second.evaluate("(block) => block.getVisualizeState()") == {}
        assert newest.evaluate("(block) => block.getVisualizeState()") == {"value": 42}
        assert page.evaluate("visualizeRequests.map(request => request.revision)") == [1, 3, 3, 4]

        page.locator("#input").fill("Show the first revision again")
        page.locator("#send").click()
        deliver_reply(10, 7, card_output("show", 1, "First revision"), "Here is the first revision.")
        expect(turns.last).to_contain_text("Here is the first revision.")
        expect(turns.last.frame_locator("iframe").locator(".revision")).to_have_text("Revision 1")
        expect(newest.frame_locator("iframe").locator(".revision")).to_have_text("Revision 4")
        assert page.evaluate("visualizeRequests.map(request => request.revision)") == [1, 3, 3, 4, 1]

        page.on("dialog", lambda dialog: dialog.accept())
        newest.locator(".visualize-more summary").click()
        newest.locator('[data-card-action="delete"]').click()
        expect(page.locator(".visualize-block.is-deleted")).to_have_count(4)
        expect(page.locator(".visualize-block iframe")).to_have_count(0)
        assert page.evaluate("removedCard.cardId") == card_id
        assert not errors, errors
        print("PASS: restored and live replies retain their own card revisions")
    finally:
        browser.close()
