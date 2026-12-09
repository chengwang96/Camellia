"""Calendar collection: one weekly reminder on several weekdays."""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
preview = root / 'dist' / 'ui-preview'
preview.mkdir(parents=True, exist_ok=True)

fixture = r"""(() => {
  window.calendarItems = [];
  window.calendarCalls = [];
  const empty = {ok:true,result:{},engines:[],providers:[],models:[],
    config:{providers:[],usage:{},active:{}},state:{}};
  window.dshDesktop = new Proxy({}, { get: (_target, name) => {
    if (name === 'settingsWindow') return true;
    if (name === 'onCalendarChanged') return fn => { window.calendarChanged = fn; };
    if (name === 'onLanguageChanged') return fn => { window.changeLanguage = fn; };
    if (name === 'calendarCommand') return calendarCommand;
    if (name === 'workbenchSettings') return async () => ({ok:true,language:'zh-CN'});
    if (String(name).startsWith('on')) return () => () => {};
    return async () => ({...empty});
  }});
  const calendarCommand = async (action, payload = {}) => {
      window.calendarCalls.push({action, payload});
      window.calendarItems ||= [];
      const visible = () => structuredClone(window.calendarItems);
      if (action === 'list') return {ok:true,items:visible()};
      if (action === 'create') {
        const item = {...payload,id:'calendar-new',status:'scheduled',completedDays:[],
          nextAt:Date.parse('2026-12-09T12:00:00Z')};
        window.calendarItems.push(item);
        window.calendarChanged?.();
        return {ok:true,items:visible()};
      }
      const item = window.calendarItems.find(entry => entry.id === payload.id);
      if (!item) return {ok:false,error:'Calendar item not found'};
      if (action === 'update') Object.assign(item, payload);
      else if (action === 'complete') item.completedDays = [...item.completedDays, payload.day];
      else if (action === 'pause') item.status = 'paused';
      else if (action === 'resume') item.status = 'scheduled';
      window.calendarChanged?.();
      return {ok:true,items:visible()};
  };
})();"""

def open_calendar(page):
    page.wait_for_function("() => document.documentElement.hasAttribute('data-settings-window')")
    page.locator('[data-view=calendar]').click()
    expect(page.locator('#calendarPage')).to_be_visible()
    expect(page.locator('#calendarPage .calendar-entry')).to_have_count(1)

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    for width, height, theme in [(1180, 820, 'light'), (390, 844, 'dark')]:
        page = browser.new_page(viewport={'width': width, 'height': height}, color_scheme=theme,
                                has_touch=width < 520, reduced_motion='reduce',
                                user_agent='Camellia Settings Test')
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script(fixture)
        page.goto((root / 'src/renderer/settings/api-settings.html').as_uri() + '?page=calendar')
        page.evaluate("""calendarItems=[{id:'calendar-brush',status:'scheduled',text:'给小猫刷牙',
          day:'2026-11-30',repeat:'weekly',weekdays:[1,3,5],time:'20:00',timeZone:'Asia/Hong_Kong',
          completedDays:['2026-11-30','2026-12-02','2026-12-04','2026-12-07'],
          lastCompleted:'2026-12-07',nextAt:Date.parse('2026-12-09T12:00:00Z'),
          completableDay:'2026-12-09',completableEarly:false,expiredDay:null,expired:false}];
          window.calendarChanged?.()""")
        open_calendar(page)
        entry = page.locator('#calendarPage .calendar-entry')
        expect(entry).to_contain_text('给小猫刷牙')
        expect(entry).to_contain_text('每周 · 周一、周三、周五')
        expect(entry).to_contain_text('下次 12月9日 20:00')
        entry.get_by_role('button', name='详情', exact=True).click()
        expect(entry).to_contain_text('完成记录')
        entry.get_by_role('button', name='编辑', exact=True).click()
        expect(page.locator('#calendarPage select')).to_have_value('weekly')
        for value in [1, 3, 5]:
            expect(page.locator(f'#calendarPage .calendar-weekday-choice input[value="{value}"]')).to_be_checked()
        page.locator('#calendarPage .calendar-weekday-choice input[value="5"]').uncheck()
        page.locator('#calendarPage .calendar-weekday-choice input[value="2"]').check()
        page.locator('#calendarPage .calendar-form button[type=submit]').click()
        page.wait_for_function("""calendarCalls.some(call => call.action === 'update'
          && JSON.stringify(call.payload.weekdays) === '[1,2,3]')""")
        expect(entry).to_contain_text('每周 · 周一、周二、周三')
        assert page.locator('#calendarPage').evaluate('node => node.scrollWidth <= node.clientWidth')
        page.screenshot(path=str(preview / f'calendar-weekly-{width}x{height}.png'), animations='disabled')
        assert not errors, errors
        page.close()
    browser.close()
print('Calendar settings: multi-weekday display, editing and narrow layout passed')
