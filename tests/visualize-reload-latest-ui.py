"""A historical card can explicitly rejoin the latest shared revision."""
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


repo = Path(__file__).resolve().parents[1]
bridge = (repo / "src/renderer/chat/visualize-card.js").read_text(encoding="utf-8")
host_css = (repo / "src/renderer/chat/visualize-card.css").read_text(encoding="utf-8")
theme = (repo / "src/renderer/shared/ui-theme.css").read_text(encoding="utf-8")

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    try:
        page = browser.new_page(viewport={"width": 1200, "height": 900})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_content(
            f"<style>{host_css}</style><style>{theme}</style>"
            '<body style="margin:0"><div style="width:900px"><div id="host"></div></div></body>'
        )
        page.add_script_tag(content=bridge)
        page.evaluate(
            """() => {
              window.requests = [];
              window.dshDesktop = {
                visualizeGet: async request => {
                  requests.push(request);
                  const revision = request.revision || 3;
                  return {ok: true, card: {
                    cardId: 'reload-card',
                    title: 'Reload test',
                    summary: revision === 1 ? 'Historical revision' : 'Latest revision',
                    mode: 'card',
                    style: 'whale',
                    layoutVersion: 2,
                    revision,
                    html: `<div id="revision">Revision ${revision}</div>`,
                    state: {},
                  }};
                },
                visualizeState: async () => ({ok: true}),
              };
              const card = CamelliaVisualize.mount({
                cardId: 'reload-card',
                title: 'Reload test',
                summary: 'Historical revision',
                mode: 'card',
                style: 'whale',
                layoutVersion: 2,
                revision: 1,
              }, {sessionId: 'reload-session', pinned: true});
              document.querySelector('#host').append(card);
            }"""
        )
        frame = page.frame_locator("iframe")
        expect(frame.locator("#revision")).to_have_text("Revision 1")
        assert page.evaluate("requests[0].revision") == 1

        page.locator(".visualize-more summary").click()
        expect(page.locator('[data-card-action="reload"]')).to_have_text("Reload latest")
        page.locator('[data-card-action="reload"]').click()

        expect(frame.locator("#revision")).to_have_text("Revision 3")
        expect(page.locator(".visualize-summary")).to_have_text("Latest revision")
        assert page.evaluate("requests.at(-1).revision") is None
        assert page.evaluate("document.querySelector('.visualize-block').dataset.visualizeRevision") == "3"
        assert not errors, errors
        print("PASS: Reload latest leaves a pinned historical card and loads the live revision")
    finally:
        browser.close()
