'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('papaparse'), require('./preview-source'));
  else root.CamelliaDataPreview = factory(root.Papa, root.CamelliaPreviewSource);
})(typeof window === 'object' ? window : globalThis, function (Papa, Source) {
  const PAGE_SIZE = 100;
  const MAX_ROWS = 1000000;
  const MAX_COLUMNS = 200;
  const MAX_SEARCH_NODES = 20000;
  const extension = file => String(file.extension || file.name?.split('.').pop() || '').replace(/^\./, '').toLowerCase();
  const supports = file => ['csv', 'tsv', 'json'].includes(extension(file));

  // Retain source blocks and compact record offsets only. Papa's cursor
  // includes quoted newlines, so page boundaries never split a record.
  async function indexTable(file, signal, onFirstPage) {
    const delimiter = extension(file) === 'tsv' ? '\t' : ',';
    const blocks = [];
    let newline, pending = '', retryAt = 0, count = 0, width = 0, truncated = false, warning = false;
    const index = {
      get count() { return count; },
      get width() { return width; },
      get truncated() { return truncated; },
      get warning() { return warning; },
      row, search,
    };
    for await (const chunk of Source.chunks(file, signal)) {
      pending += chunk.text;
      if (!chunk.last && (pending.length < retryAt || !/[\r\n]/.test(chunk.text))) continue;
      if (!newline) {
        pending = pending.replace(/^\uFEFF/, '');
        const sample = !chunk.last && pending.endsWith('\r') ? pending.slice(0, -1) : pending;
        if (!chunk.last && !/[\r\n]/.test(sample)) continue;
        newline = new Papa.ParserHandle({}).guessLineEndings(sample, '"');
      }
      const start = count, offsets = [];
      let cursor = 0, full = false;
      const parser = new Papa.Parser({ delimiter, newline, step(result) {
        const fields = result.data[0], from = cursor;
        cursor = result.meta.cursor;
        warning ||= result.errors.length > 0;
        if (!fields.some(field => field.trim())) return;
        // Keep room for a header without reducing the data row budget.
        if (count === MAX_ROWS + 1) { full = truncated = true; parser.abort(); return; }
        truncated ||= fields.length > MAX_COLUMNS;
        width = Math.max(width, Math.min(MAX_COLUMNS, fields.length));
        const end = pending.endsWith(newline, cursor) ? cursor - newline.length : cursor;
        offsets.push(from, end);
        count++;
      } });
      parser.parse(pending, 0, !chunk.last);
      // Back off geometrically while waiting for a very long quoted record
      // to close. Parsing every prefix would take quadratic time.
      retryAt = cursor ? 0 : 2 * pending.length;
      if (offsets.length) blocks.push({ start, text: pending.slice(0, cursor), offsets: Uint32Array.from(offsets) });
      pending = pending.slice(cursor);
      if (start <= PAGE_SIZE && count > PAGE_SIZE && onFirstPage) onFirstPage(index);
      if (full) break;
    }
    return index;

    function fields(raw) {
      if (!raw.includes('"')) return raw.split(delimiter, MAX_COLUMNS);
      return new Papa.Parser({ delimiter, newline }).parse(raw).data[0].slice(0, MAX_COLUMNS);
    }
    function row(number) {
      if (number < 0 || number >= count) return [];
      let lo = 0, hi = blocks.length;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (blocks[mid].start <= number) lo = mid;
        else hi = mid;
      }
      const { text, start, offsets } = blocks[lo], i = 2 * (number - start);
      return fields(text.slice(offsets[i], offsets[i + 1]));
    }
    async function search(query, first, signal) {
      const matches = new Uint32Array(Math.min(count, MAX_ROWS));
      let found = 0, deadline = performance.now() + 8;
      for (const { start, text, offsets } of blocks) {
        signal?.throwIfAborted();
        if (performance.now() > deadline) {
          await Source.yieldToUI();
          signal?.throwIfAborted();
          deadline = performance.now() + 8;
        }
        for (let i = 0; i < offsets.length; i += 2) {
          const number = start + i / 2;
          if (number < first || number >= first + MAX_ROWS) continue;
          const raw = text.slice(offsets[i], offsets[i + 1]);
          if (!query.includes('"') && !raw.toLowerCase().includes(query)) continue;
          if (fields(raw).some(value => value.toLowerCase().includes(query))) matches[found++] = number;
        }
      }
      return matches.subarray(0, found);
    }
  }
  function searchJson(value, query) {
    const matches = [], pending = [{ value, path: '$', depth: 0 }];
    let visited = 0, skipped = false;
    while (pending.length && visited < MAX_SEARCH_NODES && matches.length < 100) {
      const entry = pending.pop(); visited++;
      const target = query.startsWith('$[') ? entry.path : entry.key ?? '$';
      if (target.toLowerCase().includes(query) || (entry.value === null || typeof entry.value !== 'object') && String(entry.value).toLowerCase().includes(query)) matches.push(entry);
      if (entry.value && typeof entry.value === 'object' && entry.depth < 50) {
        const keys = Object.keys(entry.value);
        const available = Math.max(0, MAX_SEARCH_NODES - visited - pending.length);
        skipped ||= keys.length > available;
        for (const key of keys.slice(0, available).reverse()) {
          pending.push({ key, value: entry.value[key], path: entry.path + (Array.isArray(entry.value) ? `[${key}]` : `[${JSON.stringify(key)}]`), depth: entry.depth + 1 });
        }
      } else if (entry.value && typeof entry.value === 'object') skipped = true;
    }
    return { matches, limited: skipped || pending.length > 0 || visited >= MAX_SEARCH_NODES || matches.length >= 100 };
  }
  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function render(file, signal = new AbortController().signal) {
    const chinese = document.documentElement.lang.toLowerCase().startsWith('zh');
    const text = (zh, en) => chinese ? zh : en;
    const root = element('section', undefined, 'data-preview');
    const controls = element('div', undefined, 'data-preview-controls');
    const search = element('input'); search.type = 'search'; search.placeholder = text('搜索', 'Search'); search.setAttribute('aria-label', search.placeholder);
    const status = element('p', '', 'data-preview-status'); status.setAttribute('role', 'status');
    const content = element('div', undefined, 'data-preview-content');
    root.append(controls, status, content);
    const raw = message => {
      status.textContent = message;
      content.replaceChildren(element('pre', file.text, 'file-preview-text'));
    };
    if (extension(file) === 'json') {
      if (file.truncated) { raw(text('文件超过预览大小限制，无法解析完整 JSON；显示已读取的文本。', 'JSON exceeds the preview limit; showing the available text instead.')); return root; }
      let value;
      try { value = JSON.parse((file.text || '').replace(/^\uFEFF/, '')); }
      catch { raw(text('JSON 格式无效，显示原始文本。', 'Invalid JSON; showing the original text.')); return root; }
      root.classList.add('json-preview');
      search.placeholder = text('搜索字段或值', 'Search keys or values');
      search.setAttribute('aria-label', search.placeholder);
      const expand = element('button', text('展开一层', 'Expand one level'));
      expand.type = 'button';
      const all = element('button', text('全部展开', 'Expand all'));
      all.type = 'button';
      const field = element('div', undefined, 'json-search');
      field.append(search);
      const actions = element('div', undefined, 'json-actions');
      controls.append(field, actions);
      const loaders = new WeakMap();
      const collapse = element('button', text('收起全部', 'Collapse all'));
      collapse.type = 'button';
      actions.append(all, expand, collapse);
      function tree(value, label, depth = 0) {
        const keyLabel = element('span', label || '""', 'json-key');
        if (value === null || typeof value !== 'object') {
          const row = element('div', undefined, 'json-value');
          const type = value === null ? 'null' : typeof value;
          row.append(keyLabel, ': ', element('span', JSON.stringify(value), 'json-' + type));
          return row;
        }
        const keys = Object.keys(value);
        const node = element('details', undefined, 'json-node');
        const summary = element('summary');
        const size = Array.isArray(value) ? `[${keys.length}]` : `{${keys.length}}`;
        summary.append(keyLabel, ' ', element('span', size, 'json-size'));
        node.append(summary);
        node.dataset.size = keys.length;
        const children = element('div', undefined, 'json-children'); node.append(children);
        let count = 0, loaded = false;
        const more = element('button', text('加载更多', 'Load more')); more.type = 'button';
        const populate = () => {
          more.remove();
          for (const key of keys.slice(count, count + PAGE_SIZE)) children.append(tree(value[key], key, depth + 1));
          count += PAGE_SIZE;
          if (count < keys.length) children.append(more);
        };
        more.onclick = populate;
        const load = () => {
          if (!node.open || loaded) return;
          loaded = true;
          if (depth >= 50) children.append(element('p', text('已达到预览层级限制。', 'Preview depth limit reached.')));
          else populate();
        };
        loaders.set(node, load);
        node.addEventListener('toggle', load);
        return node;
      }
      const original = tree(value, '$');
      content.append(original);
      let summaryText = '';
      function unfold(recursive) {
        status.textContent = summaryText;
        let budget = 2000;
        // Breadth first so one deep branch cannot consume the entire initial budget.
        const queue = [...content.querySelectorAll(':scope > details')];
        for (const node of queue) {
          if (!node.open) {
            budget -= Math.max(1, Math.min(PAGE_SIZE, Number(node.dataset.size)));
            if (budget < 0) {
              status.textContent = text('已分批展开，点击“全部展开”继续。', 'Partial expansion. Click Expand all to continue.');
              break;
            }
            node.open = true;
            loaders.get(node)();
            if (!recursive) continue;
          }
          queue.push(...node.querySelectorAll(':scope > .json-children > details'));
        }
      }
      unfold(true);
      expand.onclick = () => unfold(false);
      all.onclick = () => unfold(true);
      collapse.onclick = () => {
        status.textContent = summaryText;
        content.querySelectorAll('details').forEach(node => { node.open = false; });
        if (!search.value.trim() && original.tagName === 'DETAILS') original.open = true;
      };
      search.oninput = () => {
        const query = search.value.trim().toLowerCase();
        if (!query) { content.replaceChildren(original); status.textContent = summaryText = ''; return; }
        const result = searchJson(value, query);
        content.replaceChildren(...result.matches.map(entry => tree(entry.value, entry.path)));
        status.textContent = summaryText = `${result.matches.length} ${text('个匹配', 'matches')}${result.limited ? text(' · 搜索结果或扫描范围已达上限', ' · Result or scan limit reached') : ''}`;
      };
    } else {
      root.classList.add('table-preview');
      const label = element('label');
      const header = element('input'); header.type = 'checkbox'; header.checked = true;
      label.append(header, document.createTextNode(text('首行为列名', 'First row is header')));
      controls.append(search, label);
      const previous = element('button', text('上一页', 'Previous')), next = element('button', text('下一页', 'Next'));
      const jump = element('input');
      jump.type = 'number'; jump.min = '1'; jump.value = '1';
      jump.setAttribute('aria-label', text('跳转到页', 'Go to page'));
      const pages = element('span');
      const pager = element('div', undefined, 'table-preview-pages');
      previous.type = next.type = 'button';
      pager.append(previous, jump, pages, next);
      controls.append(pager);
      let page = 0, filtered = null, result, filtering;
      function busy(message) {
        previous.disabled = next.disabled = jump.disabled = true;
        status.textContent = message;
      }
      const first = () => header.checked && result.count ? 1 : 0;
      function draw(requested, loading = false) {
        const { width } = result;
        const names = header.checked ? result.row(0) : [];
        const count = filtered?.length ?? Math.min(MAX_ROWS, result.count - first());
        const total = Math.max(1, Math.ceil(count / PAGE_SIZE));
        page = Math.max(0, Math.min(total - 1, Math.floor(requested)));
        const table = element('table');
        const heading = element('tr'); heading.append(element('th', '#'));
        for (let column = 0; column < width; column++) { const cell = element('th', names[column] || String(column + 1)); cell.scope = 'col'; heading.append(cell); }
        const head = element('thead'); head.append(heading); table.append(head);
        const body = element('tbody');
        for (let i = page * PAGE_SIZE; i < Math.min(count, (page + 1) * PAGE_SIZE); i++) {
          const index = filtered ? filtered[i] : i + first();
          const values = result.row(index);
          const row = element('tr'); const number = element('th', index + 1); number.scope = 'row'; row.append(number);
          for (let column = 0; column < width; column++) row.append(element('td', values[column] || ''));
          body.append(row);
        }
        table.append(body); content.replaceChildren(table);
        content.scrollTop = 0;
        if (loading) return;
        previous.disabled = page === 0; next.disabled = page + 1 >= total;
        jump.disabled = total === 1; jump.max = String(total); jump.value = String(page + 1);
        pages.textContent = '/ ' + total;
        status.textContent = count + text(' 行', ' rows') +
          (result.truncated || result.count - first() > MAX_ROWS ? text(' · 最多预览 100 万行、200 列', ' · Preview limited to 1,000,000 rows and 200 columns') : '') +
          (result.warning ? text(' · 文件格式异常，部分单元格可能不准确', ' · Parse warnings: some cells may be inaccurate') : '');
      }
      const fail = error => { if (!signal.aborted && error.name !== 'AbortError') busy(error.message); };
      const filter = async () => {
        filtering?.abort();
        filtering = new AbortController();
        const active = AbortSignal.any([signal, filtering.signal]);
        const query = search.value.trim().toLowerCase();
        busy(text('搜索中…', 'Searching…'));
        const matches = query ? await result.search(query, first(), active) : null;
        if (active.aborted) return;
        filtered = matches;
        draw(0);
      };
      previous.onclick = () => draw(page - 1); next.onclick = () => draw(page + 1);
      jump.onchange = () => draw((jump.valueAsNumber || page + 1) - 1);
      jump.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); jump.onchange(); } };
      busy(text('正在加载表格…', 'Loading table…'));
      search.disabled = header.disabled = true;
      indexTable(file, signal, partial => { result = partial; draw(0, true); }).then(index => {
        if (signal.aborted) return;
        result = index;
        search.disabled = header.disabled = false;
        search.oninput = header.onchange = () => filter().catch(fail);
        draw(0);
      }).catch(fail);
    }
    return root;
  }
  return { supports, render, indexTable, searchJson };
});
