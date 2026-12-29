'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CamelliaPreviewSource = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  const SCAN_SIZE = 32 * 1024;
  const MAX_LINE = 2048;
  const LINE_HEIGHT = 22;
  // Leave room for the viewport and avoid Chromium's layout height ceiling.
  const MAX_HEIGHT = 16000000;

  async function yieldToUI() {
    if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
    else await new Promise(resolve => setTimeout(resolve, 0));
  }

  // One decoder per preview keeps UTF-8 sequences intact across IPC reads.
  // Local (editable) files use the same indexing path after each save.
  async function* chunks(file, signal) {
    const source = file.textSource;
    const decoder = source && new TextDecoder();
    let offset = 0, deadline = performance.now() + 8;
    do {
      signal?.throwIfAborted();
      let text = file.text || '', last = true;
      if (source) {
        const bytes = await window.dshDesktop.previewTextChunk(source.token, offset);
        signal?.throwIfAborted();
        if (!bytes?.byteLength) throw new Error('Incomplete text preview.');
        offset += bytes.byteLength;
        last = offset >= source.length;
        text = decoder.decode(bytes, { stream: !last || file.truncated });
      }
      for (let start = 0; start < text.length || !start; start += SCAN_SIZE) {
        if (performance.now() > deadline) {
          await yieldToUI();
          signal?.throwIfAborted();
          deadline = performance.now() + 8;
        }
        const end = start + SCAN_SIZE;
        yield { text: text.slice(start, end), last: last && end >= text.length };
      }
      if (last) break;
    } while (true);
  }

  // Store one checkpoint per block. A file full
  // of newlines may contain over 100 million lines. Extremely long physical
  // lines are split for display without changing source line navigation.
  function createLineIndex() {
    const blocks = [];
    let count = 0, line = 1, pending = '', continued = false;
    function nextCut(text, start) {
      const end = start + MAX_LINE;
      return /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
    }
    function append(text, last) {
      const value = pending + text;
      let start = 0, end = 0;
      const block = { start: count, line, continued };
      const breaks = /\r\n?|\n/g;
      for (;;) {
        const match = breaks.exec(value);
        const complete = match && (last || match[0] !== '\r' || breaks.lastIndex < value.length);
        const stop = match ? match.index : value.length;
        while (stop - start > MAX_LINE) {
          start = nextCut(value, start);
          count++;
          continued = true;
        }
        if (!complete && !last) break;
        count++;
        line++;
        continued = false;
        if (!match) { start = value.length; break; }
        start = breaks.lastIndex;
        end = start;
      }
      pending = value.slice(start);
      if (count === block.start) return;
      block.text = value.slice(0, start);
      block.trailingBreak = !last && end === start;
      block.count = count - block.start;
      blocks.push(block);
    }
    function locate(key, value) {
      let low = 0, high = blocks.length;
      while (low + 1 < high) {
        const mid = (low + high) >> 1;
        if (blocks[mid][key] <= value) low = mid;
        else high = mid;
      }
      return low;
    }
    function unpack(block) {
      const lines = block.text.split(/\r\n?|\n/);
      if (block.trailingBreak) lines.pop();
      if (lines.length === block.count) return lines;
      const rows = [];
      for (const value of lines) {
        let pos = 0;
        while (value.length - pos > MAX_LINE) {
          const end = nextCut(value, pos);
          rows.push(value.slice(pos, end));
          pos = end;
        }
        rows.push(value.slice(pos));
      }
      return rows;
    }
    function rows(start, end) {
      const result = [];
      for (let i = locate('start', start); i < blocks.length && blocks[i].start < end; i++) {
        const block = blocks[i];
        result.push(...unpack(block).slice(Math.max(0, start - block.start), end - block.start));
      }
      return result;
    }
    function rowForLine(target) {
      if (target <= 1 || !count) return 0;
      if (target > line) return count - 1;
      let i = locate('line', target);
      while (i && blocks[i].continued && blocks[i].line === target) i--;
      const block = blocks[i];
      const lines = block.text.split(/\r\n?|\n/);
      let row = block.start;
      for (let j = 0; j < target - block.line && j < lines.length; j++) {
        row++;
        for (let pos = 0; lines[j].length - pos > MAX_LINE; pos = nextCut(lines[j], pos)) row++;
      }
      return Math.min(row, count - 1);
    }
    return { append, rows, rowForLine, get count() { return count; } };
  }

  function renderText(file, signal, targetLine = 0) {
    const index = createLineIndex();
    const viewport = document.createElement('div');
    viewport.className = 'virtual-text';
    viewport.tabIndex = 0;
    viewport.setAttribute('aria-label', file.name);
    const track = document.createElement('div');
    const visible = document.createElement('pre');
    visible.className = 'file-preview-text';
    visible.setAttribute('translate', 'no');
    visible.style.lineHeight = LINE_HEIGHT + 'px';
    track.append(visible);
    viewport.append(track);
    const status = document.createElement('p');
    status.className = 'file-preview-notice';
    status.setAttribute('role', 'status');
    status.textContent = window.CamelliaI18n.t('Loading preview…');
    viewport.append(status);
    let first = -1, end = -1, frame = 0;
    function draw() {
      frame = 0;
      const height = viewport.clientHeight;
      const range = Math.max(0, index.count * LINE_HEIGHT - height);
      const travel = Math.max(0, Math.min(MAX_HEIGHT, index.count * LINE_HEIGHT) - height);
      const top = travel ? viewport.scrollTop * range / travel : 0;
      const from = Math.max(0, Math.floor(top / LINE_HEIGHT) - 12);
      const to = Math.min(index.count, Math.ceil((top + height) / LINE_HEIGHT) + 12);
      visible.style.top = Math.round(viewport.scrollTop + from * LINE_HEIGHT - top) + 'px';
      if (first === from && end === to) return;
      first = from;
      end = to;
      visible.textContent = index.rows(from, to).join('\n');
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(draw);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(viewport);
    viewport.addEventListener('scroll', schedule, { signal });
    signal.addEventListener('abort', () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    }, { once: true });
    (async () => {
      for await (const { text, last } of chunks(file, signal)) {
        index.append(text, last);
        track.style.height = Math.min(MAX_HEIGHT, index.count * LINE_HEIGHT) + 'px';
        if (last) {
          status.remove();
          if (targetLine) {
            const height = viewport.clientHeight;
            const range = index.count * LINE_HEIGHT - height;
            if (range > 0) viewport.scrollTop = (index.rowForLine(targetLine) * LINE_HEIGHT - height / 2)
              * (Math.min(MAX_HEIGHT, index.count * LINE_HEIGHT) - height) / range;
          }
        }
        schedule();
      }
    })().catch(error => {
      if (!signal.aborted) status.textContent = error.message;
    });
    return viewport;
  }

  return { chunks, createLineIndex, renderText, yieldToUI };
});
