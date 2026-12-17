"""Subscription accounting through real settings IPC and Chromium; no paid calls."""
import csv
import io
import json
import re
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
driver = subprocess.Popen(['node', str(repo / 'tests/desktop-ui-driver.cjs')], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')

def rpc(method, payload=None):
    driver.stdin.write(json.dumps({'method': method, 'payload': payload}) + '\n')
    driver.stdin.flush()
    result = json.loads(driver.stdout.readline())
    if 'error' in result:
        raise RuntimeError(result['error'])
    return result

bridge = """(() => {
  let router = () => {};
  window.testEmitRouter = value => router(value);
  window.dshDesktop = new Proxy({}, {get: (_, method) => {
    if (method === 'onApiRouterState') return callback => { router = callback; };
    if (method.startsWith('on')) return () => () => {};
    return async payload => (await window.testRpc(method, payload)).result;
  }});
})();"""

def set_usage_more_filters(page, open):
    toggle = page.locator('#usageMoreFilters')
    if (toggle.get_attribute('aria-expanded') == 'true') != open:
        toggle.click()

try:
    rpc('configureTestApi')
    rpc('seedSubscriptionUsage')
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width': 1180, 'height': 940}, accept_downloads=True)
        errors = []
        page.on('pageerror', lambda error: errors.append(error.stack or str(error)))
        page.expose_function('testRpc', rpc)
        page.add_init_script(bridge)
        page.goto((repo / 'src/renderer/settings/api-settings.html').as_uri())
        page.wait_for_load_state('networkidle')
        page.locator('[data-view=usage]').click()
        expect(page.locator('[data-usage-source]')).to_have_count(3)
        filters = page.locator('#usagePage .usage-filter-controls .usage-filter')
        expect(filters).to_have_count(1)
        expect(page.locator('#usageMoreFiltersPanel .usage-filter')).to_have_count(2)
        expect(page.locator('#usageMoreFiltersPanel')).to_be_hidden()
        expect(page.locator('#usageMoreFilters')).to_have_attribute('aria-expanded', 'false')
        expect(page.locator('#usageClearFilters')).to_be_hidden()
        page.set_viewport_size({'width': 1440, 'height': 940})
        alignment = page.evaluate("""() => {
          const boxes = ['.usage-source-tabs', '#usageModel', '#usageMoreFilters', '#usageRange']
            .map(selector => document.querySelector(selector).getBoundingClientRect());
          return {
            heights: boxes.map(box => box.height),
            centers: boxes.map(box => box.top + box.height / 2),
          };
        }""")
        assert max(alignment['centers']) - min(alignment['centers']) <= 1, alignment
        assert max(alignment['heights']) - min(alignment['heights']) <= 1, alignment
        page.set_viewport_size({'width': 1180, 'height': 940})
        assert page.locator('#usagePage').evaluate('page => page.scrollWidth <= page.clientWidth')
        expect(page.locator('#usageRange')).to_have_value('30')
        expect(page.locator('#usageRange option[value="month"]')).to_have_text('This month')
        page.locator('#usageRange').select_option('month')
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).usageRange === 'month'")
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(3)
        assert page.locator('#usageRows').inner_text().find('gpt-5.3-codex') == -1
        assert page.evaluate("document.querySelector('#usageChartNotes').textContent.indexOf('90') === -1")
        page.locator('#usageRange').select_option('7')
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(3)
        # Explanatory copy stays in the tooltip; only exceptions are visible.
        expect(page.locator('#subscriptionCost')).not_to_contain_text('Unpriced usage')
        expect(page.locator('#subscriptionCostSummary')).to_have_attribute('title', re.compile('not your subscription bill'))
        expect(page.locator('#subscriptionCostSummary')).to_have_attribute('title', re.compile('Subscription recording started:'))
        expect(page.locator('#subscriptionPriceStatus')).to_contain_text('Unpriced tokens:')
        page.locator('#subscriptionPricesRefresh').click()
        expect(page.locator('#subscriptionPricesRefresh')).to_be_enabled(timeout=35000)
        expect(page.locator('#subscriptionCostSummary')).to_have_attribute('title', re.compile('LiteLLM'))
        assert '{0}' not in page.locator('#subscriptionCostSummary').get_attribute('title')
        expect(page.locator('#usageRows')).not_to_contain_text('gpt-5.3-codex')

        set_usage_more_filters(page, True)
        expect(page.locator('#usageMoreFiltersPanel')).to_be_visible()
        page.locator('#usageProvider').select_option('subscription:codex')
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(2)
        expect(page.locator('#usageClearFilters')).to_be_visible()
        page.locator('#usageKey').select_option('subscription:codex:default')
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(1)
        expect(page.locator('#usageMoreFiltersCount')).to_have_text('2')
        expect(page.locator('#usageRows')).to_contain_text('Personal')
        expect(page.locator('#usageRows')).to_contain_text('11K')
        expect(page.locator('#subscriptionCost')).to_have_text('$0.02')
        expect(page.locator('#usageRows .usage-cost-cell')).to_contain_text('$0.02')
        expect(page.locator('#subscriptionPriceStatus')).to_be_hidden()
        page.locator('[data-usage-metric="calls"]').click()
        expect(page.locator('#usageChart .line-chart')).to_have_count(1)

        page.locator('#usageRange').select_option('all')
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(2)
        hover_states = {}
        for selector in ('#subscriptionPricesRefresh', '#usageViewAll'):
            page.mouse.move(0, 0)
            page.locator(selector).hover()
            page.wait_for_timeout(200)
            hover_states[selector] = page.locator(selector).evaluate("""el => {
              const style = getComputedStyle(el);
              return { background: style.backgroundColor, height: el.getBoundingClientRect().height,
                radius: style.borderRadius };
            }""")
        assert hover_states['#subscriptionPricesRefresh'] == hover_states['#usageViewAll'], hover_states
        assert hover_states['#usageViewAll']['background'] != 'rgba(0, 0, 0, 0)', hover_states
        page.locator('[data-view=providers]').click()
        page.locator('#refreshApiStatus').hover()
        page.wait_for_timeout(200)
        rail = page.locator('#refreshApiStatus').evaluate("""el => {
          const style = getComputedStyle(el);
          return { background: style.backgroundColor, height: el.getBoundingClientRect().height,
            radius: style.borderRadius, font: style.fontSize, pad: style.padding };
        }""")
        page.wait_for_timeout(200)
        page.locator('[data-view=usage]').click()
        page.locator('#usageViewAll').hover()
        page.wait_for_timeout(200)
        view_all = page.locator('#usageViewAll').evaluate("""el => {
          const style = getComputedStyle(el);
          return { background: style.backgroundColor, height: el.getBoundingClientRect().height,
            radius: style.borderRadius, font: style.fontSize, pad: style.padding };
        }""")
        assert rail == view_all, (rail, view_all)
        mix = page.locator('#usageChart .usage-mix-bar button').first
        mix_model = mix.get_attribute('data-usage-mix-model')
        mix_provider = mix.get_attribute('data-usage-mix-provider')
        expect(page.locator('#usageChart .usage-mix-bar button')).to_have_count(2)
        mix.hover()
        page.wait_for_timeout(200)
        assert mix.evaluate("el => new DOMMatrixReadOnly(getComputedStyle(el).transform).m22") > 1.2
        row = page.locator('#usageChart .usage-mix-row').first
        row.hover()
        page.wait_for_timeout(200)
        assert row.evaluate("el => new DOMMatrixReadOnly(getComputedStyle(el).transform).a") > 1
        mix.click()
        expect(page.locator('#usageProvider')).to_have_value(mix_provider)
        expect(page.locator('#usageModel')).to_have_value(mix_model)
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(1)
        expect(page.locator('#usageChart .usage-mix-row')).to_have_count(1)
        selected = page.locator('#usageChart .usage-mix-bar button[aria-pressed="true"]')
        expect(selected).to_have_attribute('title', re.compile('Clear this filter'))
        selected.click()
        expect(page.locator('#usageProvider')).to_have_value('')
        expect(page.locator('#usageModel')).to_have_value('')
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(4)
        destination = page.locator('#usageDestinations .usage-destination').first
        destination_model = destination.get_attribute('data-usage-model')
        expect(destination).to_have_attribute('title', re.compile('Filter by model'))
        destination.click()
        expect(page.locator('#usageModel')).to_have_value(destination_model)
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(1)
        expect(page.locator('#usageDestinations .usage-destination')).to_have_count(1)
        page.locator('#usageClearFilters').click()
        expect(page.locator('#usageClearFilters')).to_be_hidden()
        expect(page.locator('#usageMoreFiltersPanel')).to_be_hidden()
        expect(page.locator('#usageMoreFiltersCount')).to_be_hidden()
        expect(page.locator('[data-usage-source="all"]')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('#usageProvider')).to_have_value('')
        expect(page.locator('#usageKey')).to_have_value('')
        expect(page.locator('#usageModel')).to_have_value('')
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(4)
        expect(page.locator('#usageSourceLegend [data-usage-source-item]')).to_have_count(2)
        expect(page.locator('#usageSourceLegend button')).to_have_count(0)
        expect(page.locator('#usageSourceLegend [aria-pressed]')).to_have_count(0)
        expect(page.locator('#usageSourceLegend .usage-source-item')).to_have_count(2)

        bars = page.evaluate("""() => {
          const summary = document.querySelector('#usageSourceBar');
          const mix = document.querySelector('#usageChart .usage-mix-bar');
          const summaryStyle = getComputedStyle(summary);
          const mixStyle = getComputedStyle(mix);
          const segment = summary.querySelector('button');
          return {
            classes: mix.className.split(' ').every(name => summary.classList.contains(name)),
            height: [summaryStyle.height, mixStyle.height],
            gap: [summaryStyle.gap, mixStyle.gap],
            background: [summaryStyle.backgroundColor, mixStyle.backgroundColor],
            rounded: [getComputedStyle(segment).borderTopLeftRadius, getComputedStyle(mix.firstElementChild).borderTopLeftRadius],
          };
        }""")
        assert bars['classes'] and bars['height'][0] == bars['height'][1] and bars['gap'][0] == bars['gap'][1], bars
        assert bars['background'][0] == bars['background'][1] and bars['rounded'][0] == bars['rounded'][1], bars
        expect(page.locator('#usageSourceBar[aria-hidden]')).to_have_count(0)
        segment = page.locator('#usageSourceBar button').first
        segment.click()
        page.wait_for_timeout(350)
        selected_bar = page.locator('#usageSourceBar').evaluate("""el => {
          const segment = el.querySelector('button');
          const style = getComputedStyle(segment);
          return { height: segment.getBoundingClientRect().height, box: style.boxShadow,
            filter: style.filter, pressed: segment.getAttribute('aria-pressed') };
        }""")
        assert selected_bar['pressed'] == 'true' and selected_bar['box'] == 'none', selected_bar
        assert selected_bar['filter'] != 'none', selected_bar
        assert selected_bar['height'] == 12, selected_bar
        page.locator('#usageSourceBar button').first.click()
        page.wait_for_timeout(350)
        segment.hover()
        page.wait_for_timeout(200)
        hovered = segment.evaluate("""el => {
          const style = getComputedStyle(el);
          return [new DOMMatrixReadOnly(style.transform).m22, style.filter, el.getAttribute('aria-pressed')];
        }""")
        assert hovered == [1, 'none', 'false'], hovered

        legend_before = page.locator('#usageSourceLegend').inner_text()
        page.locator('#usageSourceLegend .usage-source-item').last.click()
        page.wait_for_timeout(300)
        assert page.locator('#usageSourceLegend').inner_text() == legend_before
        expect(page.locator('[data-usage-source="all"]')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(4)
        set_usage_more_filters(page, True)
        page.locator('#usageProvider').select_option('subscription:codex')
        page.locator('#usageKey').select_option('subscription:codex:default')
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(2)
        with page.expect_download() as download:
            page.locator('#exportUsage').click()
        rows = list(csv.DictReader(io.StringIO(Path(download.value.path()).read_text(encoding='utf-8-sig'))))
        assert len(rows) == 2 and all(row['Source'] == 'subscription' for row in rows)
        current = next(row for row in rows if row['Model'] == 'gpt-5.4')
        assert current['Input tokens'] == '10000' and current['Cache-read tokens'] == '8000'
        assert abs(float(current['Standard API estimate (USD)']) - .022) < 1e-10
        assert current['Account / Key ID'] == 'subscription:codex:default'

        page.locator('#usageKey').select_option('subscription:codex:account-1')
        expect(page.locator('#subscriptionCost')).to_have_text('Unavailable')
        expect(page.locator('#usageRows')).to_contain_text('future-model')
        page.locator('#usageProvider').select_option('test')
        expect(page.locator('#subscriptionCostCard')).to_be_visible()
        expect(page.locator('#subscriptionCost')).to_have_text('—')
        expect(page.locator('#subscriptionCostDetail')).to_contain_text('No usage in this period')
        expect(page.locator('#usageRows')).not_to_contain_text('future-model')
        page.evaluate('''() => {
          const today = localDay(new Date());
          live.usageArchive = [
            {id: 'history-test', providerId: 'test', providerName: 'Local test', keyName: 'Earlier key',
              usage: {requests: 2, inputTokens: 200, outputTokens: 8,
                byModel: {'test-model': {requests: 2, inputTokens: 200, outputTokens: 8}},
                daily: {[today]: {'test-model': {requests: 1, inputTokens: 50, outputTokens: 2}}}}},
            {id: 'history-gone', providerId: 'gone', providerName: 'Removed provider', keyName: 'Former account',
              usage: {requests: 1, inputTokens: 25, byModel: {'test-model': {requests: 1, inputTokens: 25}}}},
            {id: 'history-gone-second', providerId: 'gone', providerName: 'Removed provider', keyName: 'Another account',
              usage: {requests: 1, inputTokens: 15, byModel: {'test-model': {requests: 1, inputTokens: 15}}}}
          ];
          fillUsageFilters(); renderUsage();
        }''')
        page.locator('#usageProvider').select_option('test')
        expect(page.locator('#usageKey')).to_contain_text('Earlier key')
        assert page.evaluate("usageData.filter(row => row.keyId === 'history-test').reduce((sum, row) => sum + row.inputTokens, 0)") == 200
        page.locator('#usageRange').select_option('7')
        assert page.evaluate("usageData.filter(row => row.keyId === 'history-test').reduce((sum, row) => sum + row.inputTokens, 0)") == 50
        page.locator('#usageRange').select_option('all')
        page.locator('#usageProvider').select_option('history:gone')
        assert page.evaluate("usageData.some(row => row.keyId === 'history-gone' && row.inputTokens === 25)")
        assert page.evaluate("usageData.some(row => row.keyId === 'history-gone-second' && row.inputTokens === 15)")
        expect(page.locator('#usageProvider option[value="history:gone"]')).to_have_count(1)
        page.evaluate('''() => { live.usageArchive = []; fillUsageFilters(); renderUsage(); }''')

        # A key's Usage shortcut must replace subscription provider, account and model filters.
        page.locator('#usageProvider').select_option('subscription:codex')
        page.locator('#usageKey').select_option('subscription:codex:account-1')
        page.locator('#usageModel').select_option('future-model')
        page.locator('[data-view=providers]').click()
        page.locator('#providers [data-select=test]').first.click()
        page.locator('[data-toggle-key=test-key]').click()
        page.locator('[data-key-usage=test-key]').click()
        expect(page.locator('#usageProvider')).to_have_value('test')
        expect(page.locator('#usageKey')).to_have_value('test-key')
        expect(page.locator('#usageModel')).to_have_value('')
        expect(page.locator('#usageMetric')).to_have_value('tokens')
        expect(page.locator('#subscriptionCostCard')).to_be_visible()
        expect(page.locator('#subscriptionPricesRefresh')).to_be_hidden()

        # Restart the real main-process harness and reload persisted counters.
        rpc('restart')
        page.reload(); page.wait_for_load_state('networkidle')
        page.locator('[data-view=usage]').click()
        expect(page.locator('#usageRange')).to_have_value('all')
        page.locator('#usageRange').select_option('7')
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(3)
        page.locator('[data-view=general]').click()
        page.locator('#language').select_option('zh-CN')
        expect(page.locator('html')).to_have_attribute('lang', 'zh-CN')
        page.locator('[data-view=usage]').click()
        assert page.locator('#usagePage').evaluate('page => page.scrollWidth <= page.clientWidth')
        expect(page.locator('#subscriptionCostSummary')).to_have_attribute('title', re.compile('不代表订阅实际账单'))
        expect(page.locator('#usageRows')).to_contain_text('订阅')
        preview = repo / 'dist/ui-preview'
        preview.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(preview / 'settings-subscription-usage.png'), full_page=True)
        page.set_viewport_size({'width': 560, 'height': 900})
        assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')

        # A real refresh click fills an old tiered aggregate from stored base
        # rates, keeps the estimate label in Chinese, and survives a restart.
        rpc('seedHistoricalSubscriptionUsage')
        page.reload(); page.wait_for_load_state('networkidle')
        page.locator('[data-view=usage]').click()
        expect(page.locator('#usageRange')).to_have_value('7')
        page.locator('#usageRange').select_option('all')
        set_usage_more_filters(page, True)
        page.locator('#usageProvider').select_option('subscription:codex')
        page.locator('#usageKey').select_option('subscription:codex:default')
        page.locator('#usageModel').select_option('gpt-6.1-sol')
        set_usage_more_filters(page, False)
        expect(page.locator('#subscriptionPriceStatus')).to_contain_text('未定价 token：401,000')
        expect(page.locator('#subscriptionPricesRefresh')).to_have_text('刷新价格表')
        expect(page.locator('#subscriptionPricesRefresh')).to_have_attribute('title', '刷新并补算')
        page.locator('#subscriptionPricesRefresh').click()
        expect(page.locator('#subscriptionPricesRefresh')).to_be_enabled()
        expect(page.locator('#subscriptionCost')).to_contain_text('0.43')
        expect(page.locator('#subscriptionCostSummary')).to_have_attribute('title', re.compile('历史估算：401,000 token（按基准单价）'))
        expect(page.locator('#subscriptionPriceStatus')).to_be_hidden()
        page.locator('#subscriptionCostCard').screenshot(path=str(preview / 'settings-subscription-cost.png'))
        first = rpc('subscriptionUsageSnapshot')['result']['accounts']
        page.locator('#subscriptionPricesRefresh').click()
        expect(page.locator('#subscriptionPricesRefresh')).to_be_enabled()
        assert rpc('subscriptionUsageSnapshot')['result']['accounts'] == first
        with page.expect_download() as download:
            page.locator('#exportUsage').click()
        exported = list(csv.DictReader(io.StringIO(Path(download.value.path()).read_text(encoding='utf-8-sig'))))
        assert exported[0]['Historical estimate tokens'] == '401000'
        assert exported[0]['Unpriced tokens'] == '0'
        rpc('restart')
        assert rpc('subscriptionUsageSnapshot')['result']['accounts'] == first
        rpc('setPriceRefreshOffline', True)
        page.locator('#subscriptionPricesRefresh').click()
        expect(page.locator('#subscriptionPricesRefresh')).to_be_enabled()
        expect(page.locator('#subscriptionCostSummary')).to_have_attribute('title', re.compile('历史估算'))
        expect(page.locator('#subscriptionPriceStatus')).to_have_text('刷新失败，使用缓存价格。')
        assert rpc('subscriptionUsageSnapshot')['result']['accounts'] == first
        page.set_viewport_size({'width': 1180, 'height': 940})
        page.evaluate('''() => {
          for (let element = document.getElementById('subscriptionCostCard'); element; element = element.parentElement) element.scrollTop = 0;
          window.scrollTo(0, 0);
        }''')
        page.screenshot(path=str(preview / 'settings-subscription-repricing.png'), full_page=True)
        page.set_viewport_size({'width': 560, 'height': 900})
        assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
        page.set_viewport_size({'width': 1180, 'height': 940})
        page.evaluate('''() => {
          usageSource = 'all';
          $('usageProvider').value = '';
          $('usageKey').value = '';
          $('usageModel').value = '';
          $('usageRange').value = 'all';
          live.subscriptionUsage.accounts[0].provider = 'ChatGPT / Codex';
          live.subscriptionUsage.accounts[0].label = 'ChatGPT / Codex · default';
          fillUsageFilters(); renderUsage();
        }''')
        expect(page.locator('#usageDestinations .usage-destination-meta').first).to_have_css('white-space', 'nowrap')
        expect(page.locator('#usageDestinations .usage-destination-meta').first).to_have_css('overflow-x', 'hidden')
        expect(page.locator('#usageDestinations .usage-destination-meta').first).to_have_css('text-overflow', 'ellipsis')
        page.evaluate('''() => {
          const day = Object.keys(live.subscriptionUsage.accounts[0].usage.daily)[0];
          const add = (id, model, tokens) => {
            const stats = {requests: 1, failures: 0, cancelled: 0, inputTokens: tokens, outputTokens: 0,
              cacheReadTokens: 0, cacheWriteTokens: 0, unreported: 0, reasoningTokens: 0,
              estimatedCostUsd: 0, pricedTokens: 0, unpricedTokens: tokens, approximateTokens: 0};
            live.subscriptionUsage.accounts.push({id: 'codex:' + id, engine: 'codex', accountId: id,
              label: 'Layout ' + id, provider: 'ChatGPT / Codex',
              usage: {byModel: {[model]: stats}, daily: {[day]: {[model]: stats}}, ...stats}});
          };
          add('layout-1', 'layout-model-1', 6200);
          add('layout-2', 'layout-model-2', 5300);
          fillUsageFilters(); renderUsage();
        }''')
        balance = page.evaluate('''() => {
          const contentBottom = selector => {
            const root = document.querySelector(selector);
            return Math.max(...[...root.querySelectorAll('*')].filter(node => node.getClientRects().length)
              .map(node => node.getBoundingClientRect().bottom));
          };
          return {
            gap: Math.abs(contentBottom('.usage-trend-panel') - contentBottom('.usage-destinations-panel')),
            destinationHeight: document.querySelector('.usage-destination').getBoundingClientRect().height,
          };
        }''')
        assert balance['gap'] <= 40, balance
        assert 43 <= balance['destinationHeight'] <= 50, balance
        page.locator('.usage-analysis').screenshot(path=str(preview / 'settings-usage-balanced.png'))
        errors = [error for error in errors if 'feishu-settings.js' not in error]
        assert not errors, errors
        browser.close()
    print('PASS: subscription filters, cost display, historical repricing, repeated refresh, offline cache, CSV, restart, Chinese and compact layout')
finally:
    try:
        rpc('cleanup')
    finally:
        driver.terminate()
