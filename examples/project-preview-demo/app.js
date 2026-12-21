'use strict';

const $ = id => document.getElementById(id);
const state = { count: 0, note: '', upload: null, events: [], alternate: false };
const colors = ['#4254d7', '#bfe8d4'];

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...options.headers },
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '本地服务请求失败');
  return result;
}

function render(next) {
  Object.assign(state, next);
  $('countValue').textContent = state.count;
  $('noteValue').textContent = state.note || '（空）';
  $('uploadResult').hidden = !state.upload;
  if (state.upload) {
    $('uploadSummary').textContent = `${state.upload.name} · ${state.upload.size} bytes`;
    $('uploadPreview').textContent = state.upload.preview || '(空文件)';
  }
  $('emptyLog').hidden = state.events.length > 0;
  $('stateLog').replaceChildren(...state.events.map(item => {
    const row = document.createElement('li');
    const title = document.createElement('strong'); title.textContent = item.type;
    const detail = document.createElement('span'); detail.textContent = item.detail;
    const time = document.createElement('time'); time.textContent = new Date(item.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    row.append(title, detail, time);
    return row;
  }));
}

$('incrementButton').addEventListener('click', async () => {
  render(await api('/api/increment', { method: 'POST' }));
});

$('resetButton').addEventListener('click', async () => {
  render(await api('/api/reset', { method: 'POST' }));
  $('noteInput').value = '';
  $('passwordInput').value = '';
  $('uploadInput').value = '';
  $('uploadName').textContent = '验证审批、路径与上传结果';
});

$('noteForm').addEventListener('submit', async event => {
  event.preventDefault();
  render(await api('/api/note', { method: 'POST', body: JSON.stringify({ note: $('noteInput').value }) }));
});

$('uploadInput').addEventListener('change', () => {
  $('uploadName').textContent = $('uploadInput').files[0]?.name || '验证审批、路径与上传结果';
});

$('uploadForm').addEventListener('submit', async event => {
  event.preventDefault();
  const file = $('uploadInput').files[0];
  if (!file) {
    $('uploadName').textContent = '请先选择一个文本文件';
    $('uploadInput').focus();
    return;
  }
  const content = await file.text();
  render(await api('/api/upload', {
    method: 'POST',
    headers: { 'content-type': 'text/plain; charset=utf-8', 'x-file-name': file.name },
    body: content,
  }));
});

const canvas = $('chartCanvas');
const context = canvas.getContext('2d');
const data = [3, 5, 2, 7, 4, 6, 3];

function drawChart() {
  const rect = canvas.getBoundingClientRect();
  const ratio = devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(rect.width * ratio));
  canvas.height = Math.max(1, Math.round(rect.height * ratio));
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  const width = rect.width, height = rect.height;
  const left = 36, bottom = height - 30, top = 24;
  context.clearRect(0, 0, width, height);
  context.strokeStyle = '#dce2ef';
  context.lineWidth = 1;
  for (let index = 0; index < 4; index++) {
    const y = top + ((bottom - top) * index / 3);
    context.beginPath(); context.moveTo(left, y); context.lineTo(width - 16, y); context.stroke();
  }
  const available = width - left - 30;
  const gap = available / data.length;
  data.forEach((value, index) => {
    const x = left + gap * index + gap * .2;
    const barWidth = Math.max(8, gap * .55);
    const fixedHeight = (bottom - top) * value / 8;
    const openHeight = (bottom - top) * (8 - value) / 16;
    context.fillStyle = colors[0];
    context.fillRect(x, bottom - fixedHeight, barWidth, fixedHeight);
    context.fillStyle = colors[1];
    context.fillRect(x, bottom - fixedHeight - openHeight - 4, barWidth, openHeight);
    context.fillStyle = '#68718a';
    context.font = '10px "Cascadia Code", monospace';
    context.textAlign = 'center';
    context.fillText(['一', '二', '三', '四', '五', '六', '日'][index], x + barWidth / 2, height - 10);
  });
}

$('contrastButton').addEventListener('click', () => {
  state.alternate = !state.alternate;
  colors[0] = state.alternate ? '#ff8b73' : '#4254d7';
  colors[1] = state.alternate ? '#bfe8d4' : '#bfe8d4';
  $('contrastButton').textContent = state.alternate ? '恢复配色' : '切换配色';
  drawChart();
});

new ResizeObserver(drawChart).observe(canvas);
render({ count: 0, note: '', upload: null, events: [] });
drawChart();
api('/api/state').then(render).catch(error => {
  $('emptyLog').textContent = error.message;
});
