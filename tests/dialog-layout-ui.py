"""Measure desktop modal geometry with real markup and isolated renderer styles."""
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1] / "src"
SIZES = [(1280, 800), (768, 1024), (844, 390), (560, 360),
         (412, 915), (390, 844), (360, 800), (320, 640)]
# JS-created shells. Their feature-specific tests exercise actual actions.
DYNAMIC = {
    "workbench": ["git-confirm-dialog", "network-notice", "web-layout-dialog",
                  "visualize-revision-dialog", "message-delete-dialog",
                  "computer-use-preview-dialog", "question-dialog queue-editor"],
    "remote": ["mobile-logout", "tailnet-diagnostics"],
}

MEASURE = """() => [...document.querySelectorAll('dialog,.ws-mask,.perm-mask')].map(host => {
  const native = host.matches('dialog');
  const panel = native ? host : host.firstElementChild;
  if (host.dataset.dynamic) host.parentElement.append(host);
  if (native) host.showModal();
  else host.classList.add('visible');
  const box = panel.getBoundingClientRect();
  const style = getComputedStyle(panel);
  const errors = [];
  if (!style.getPropertyValue('--dialog-padding')) errors.push('missing shared styles');
  if (!box.width || box.left < 7 || box.top < 7 ||
      Math.abs(box.left + box.right - innerWidth) > 2 ||
      Math.abs(box.top + box.bottom - innerHeight) > 2)
    errors.push(['bounds', box.toJSON()]);
  if (panel.scrollWidth > panel.clientWidth + 1 ||
      (style.overflowY === 'hidden' && panel.scrollHeight > panel.clientHeight + 1))
    errors.push(['overflow', panel.scrollWidth, panel.scrollHeight]);
  for (const el of panel.querySelectorAll('h2,h3,button,input,textarea,select,p,label,.perm-title')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || el.closest('details:not([open])') && !el.closest('summary')) continue;
    const gaps = [r.left - box.left, box.right - r.right];
    // A scrollable region can place its children outside the visible vertical slice.
    if (!el.closest('.ws-scroll') && panel.scrollHeight <= panel.clientHeight + 1)
      gaps.push(r.top - box.top, box.bottom - r.bottom);
    if (Math.min(...gaps) < 5) errors.push(['inset', el.id || el.tagName, gaps]);
    if (el.matches('p') && el.scrollWidth > el.clientWidth + 1)
      errors.push(['unwrapped', el.id]);
  }
  if (native) host.close();
  else host.classList.remove('visible');
  return [host.id, errors];
})"""


def prepare(page, path):
    page.goto(path.as_uri())
    page.evaluate("""classes => {
      const channels = document.querySelector('#channelsPage');
      if (channels) { channels.hidden = false; channels.style.display = 'block'; }
      for (const name of classes) {
        const d = document.createElement('dialog');
        d.className = d.id = name;
        d.dataset.dynamic = 'true';
        (document.querySelector('main.device-settings') || document.body).append(d);
      }
      for (const p of document.querySelectorAll('#deleteTitle,#deleteArchivedTitle,#deleteError,#syncTitle')) {
        p.textContent = 'W'.repeat(160);
        p.hidden = false;
      }
    }""", DYNAMIC.get(path.stem, []))
    for script in ("shared/i18n-messages.js", "shared/i18n.js", "renderer/shared/i18n.js"):
        page.evaluate("source => { (0,eval)(source) }", (ROOT / script).read_text(encoding="utf8"))


with sync_playwright() as driver:
    browser = driver.chromium.launch(headless=True)
    page = browser.new_page(reduced_motion="reduce")
    # Load real CSS without starting engines or invoking desktop IPC.
    page.route("**/*", lambda route: route.abort() if route.request.resource_type == "script" else route.continue_())
    failures = []
    count = 0
    for path in sorted((ROOT / "renderer").rglob("*.html")):
        prepare(page, path)
        for lang, theme in [("en", "light"), ("zh-CN", "dark")]:
            page.evaluate("""([lang, theme]) => {
              CamelliaI18n.setLanguage(lang);
              document.documentElement.dataset.theme = theme;
            }""", [lang, theme])
            for width, height in SIZES:
                page.set_viewport_size({"width": width, "height": height})
                for name, errors in page.evaluate(MEASURE):
                    count += 1
                    if errors:
                        failures.append((path.name, lang, width, name, errors))
    browser.close()
    assert count >= 39 * len(SIZES) * 2, count
    assert not failures, failures[:10]
    print(f"PASS: {count} dialog layout checks")
