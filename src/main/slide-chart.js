'use strict';

// Render cached DrawingML data only. Unsupported axes and combinations keep
// the table representation so the preview never invents a coordinate system.
const SSF = require('ssf');
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const round = n => Math.round(n * 1000) / 1000;
const numeric = value => value == null || !String(value).trim() ? NaN : Number(value);

// Fit only cached observations. Work in normalized coordinates to avoid
// raising large serial dates to high powers in the normal equations.
function trendFit(spec, points) {
  const {type,period,intercept} = spec;
  if (type === 'movingAvg') {
    if (!Number.isInteger(period) || period < 2 || period > points.length) return null;
    return { points:points.slice(period-1).map(([x],i)=>[x,points.slice(i,i+period).reduce((sum,p)=>sum+p[1],0)/period]) };
  }
  const logX = type==='log' || type==='power', logY = type==='exp' || type==='power';
  if (!['linear','poly','log','exp','power'].includes(type)) return null;
  const degree = type==='poly' ? spec.order : 1;
  if (!Number.isInteger(degree) || degree<1 || degree>6 || points.length<=degree) return null;
  const xs = points.map(([x])=>logX ? Math.log(x) : x);
  const ys = points.map(([,y])=>logY ? Math.log(y) : y);
  if (![...xs,...ys].every(Number.isFinite)) return null;
  const fixed = intercept != null && !logX;
  const offset = fixed ? 0 : Math.min(...xs);
  const span = Math.max(...xs.map(x=>Math.abs(x-offset)));
  if (!span) return null;
  const z = xs.map(x=>(x-offset)/span);
  const constant = fixed ? (logY ? Math.log(intercept) : intercept) : 0;
  const powers = Array.from({length:degree+1-Number(fixed)},(_,i)=>i+Number(fixed));
  const matrix = powers.map(i=>[
    ...powers.map(j=>z.reduce((s,x)=>s+x**(i+j),0)),
    z.reduce((s,x,j)=>s+x**i*(ys[j]-constant),0),
  ]);
  for (let i=0;i<matrix.length;i++) {
    let pivot=i;
    for (let j=i+1;j<matrix.length;j++) if (Math.abs(matrix[j][i])>Math.abs(matrix[pivot][i])) pivot=j;
    [matrix[i],matrix[pivot]]=[matrix[pivot],matrix[i]];
    const div=matrix[i][i];
    if (Math.abs(div)<1e-12) return null;
    matrix[i]=matrix[i].map(n=>n/div);
    matrix.forEach((row,j)=>{ if (j!==i) matrix[j]=row.map((n,k)=>n-row[i]*matrix[i][k]); });
  }
  const coeff=matrix.map(row=>row.at(-1));
  if (fixed) coeff.unshift(constant);
  const predict = x=>coeff.reduceRight((sum,c)=>sum*x+c,0);
  const mean=ys.reduce((s,y)=>s+y,0)/ys.length;
  const total=ys.reduce((s,y)=>s+(y-mean)**2,0);
  const residual=ys.reduce((s,y,i)=>s+(y-predict(z[i]))**2,0);
  const fmt=n=>String(+n.toPrecision(5));
  const m=coeff[1]/span, b=coeff[0]-offset*m;
  const add=n=>n<0 ? ' − '+fmt(-n) : ' + '+fmt(n);
  let eq=fmt(m)+(logX?' ln(x)':'x')+add(b);
  if (logY) eq=fmt(Math.exp(b))+(logX?' x^'+fmt(m):' exp('+fmt(m)+'x)');
  if (degree>1) {
    const raw=coeff.reduceRight((acc,c)=>{
      const next=[c,...acc.map(n=>n/span)];
      acc.forEach((n,i)=>{next[i]-=offset*n/span;});
      return next;
    },[]);
    eq=raw.map((n,i)=>(i===degree?fmt(n):add(n))+(i>1?'x^'+i:i?'x':'')).reverse().join('');
  }
  const lo=Math.min(...points.map(p=>p[0]))-spec.backward;
  const hi=Math.max(...points.map(p=>p[0]))+spec.forward;
  const samples=Array.from({length:101},(_,i)=>{
    const x=lo+(hi-lo)*i/100;
    const y=predict(((logX?Math.log(x):x)-offset)/span);
    return [x,logY?Math.exp(y):y];
  });
  if (!samples.flat().every(Number.isFinite)) return null;
  return {points:samples, label:[spec.equation && 'y = '+eq,spec.r2 && total>0 && 'R² = '+fmt(1-residual/total)].filter(Boolean).join('   ')};
}

function scale(values, axis, zero) {
  if (axis.log) {
    const positive = values.filter(v => v > 0);
    if (!positive.length || axis.log < 2 || axis.log > 1000) return null;
    const exponent = n => Math.log(n) / Math.log(axis.log);
    const lo = axis.min == null ? Math.floor(exponent(Math.min(...positive)) + 1e-10) : exponent(axis.min);
    let hi = axis.max == null ? Math.ceil(exponent(Math.max(...positive)) - 1e-10) : exponent(axis.max);
    if (lo === hi && axis.max == null) hi++;
    if (!Number.isFinite(lo + hi) || hi <= lo) return null;
    const ticks = [];
    for (let k = Math.ceil(lo - 1e-10); k <= hi + 1e-10; k += Math.max(1, Math.ceil((hi-lo)/10))) ticks.push(axis.log ** k);
    if (!ticks.length) ticks.push(axis.min, axis.max);
    return { ticks, ratio: n => n > 0 ? (axis.reverse ? hi-exponent(n) : exponent(n)-lo)/(hi-lo) : NaN };
  }
  let low = Math.min(...values), high = Math.max(...values);
  if (zero) { low = Math.min(low, 0); high = Math.max(high, 0); }
  low = axis.min ?? low;
  high = axis.max ?? high;
  if (low === high) high += Math.abs(low) * .1 || 1;
  const raw = (high - low) / (axis.intervals || 8);
  const base = 10 ** Math.floor(Math.log10(raw));
  const step = axis.step || base * [1, 2, 5, 10].find(n => base * n >= raw);
  if (!(step > 0) || !Number.isFinite(step)) return null;
  const min = axis.min ?? Math.floor((low < 0 ? low*1.05 : low) / step) * step;
  const max = axis.max ?? Math.ceil((high > 0 && !axis.percent ? high*1.05 : high) / step) * step;
  const intervals = (max-min)/step;
  if (!(max > min) || !Number.isFinite(intervals)) return null;
  // Thin before allocating ticks. Preserve the data mapping and explicit bounds.
  let spacing = step;
  if (intervals > 30) {
    const target = intervals/(axis.intervals || 8);
    const magnitude = 10 ** Math.floor(Math.log10(target));
    spacing = step*magnitude*[1,2,5,10].find(n=>n*magnitude>=target);
  }
  // A thinned grid anchored at the axis minimum can skip zero when the range
  // crosses it (for example -35..65 with an even spacing). Anchor that grid at
  // zero instead so a crossing always gets a zero tick and label.
  let ticks;
  if (spacing > step && min < 0 && max > 0) {
    const first = Math.ceil((min - spacing * 1e-10) / spacing);
    const last = Math.floor((max + spacing * 1e-10) / spacing);
    ticks = first <= last ? Array.from({ length: last - first + 1 }, (_, i) => {
      const tick = (first + i) * spacing;
      return Math.abs(tick) < spacing * 1e-10 ? 0 : tick;
    }) : [];
  }
  if (!ticks?.length) ticks = Array.from({ length: Math.floor((max-min)/spacing + 1e-8) + 1 }, (_, i) => {
    const tick = min + i * spacing;
    return Math.abs(tick) < spacing * 1e-10 ? 0 : tick;
  });
  return { ticks, thinned: spacing > step, ratio: n => axis.reverse ? (max-n)/(max-min) : (n-min)/(max-min) };
}

function numberLabel(n, pattern, date1904) {
  if (pattern && pattern !== 'General' && pattern.length < 256) {
    try { return SSF.format(pattern, n, { date1904 }); } catch { /* use general format */ }
  }
  return String(+n.toPrecision(10));
}

// Dividing by a display unit can collapse distinct ticks into the same label
// (0..500 in thousands with a "0" format prints five zeros). Keep the first
// pattern whose labels stay unique, adding decimals before falling back.
function decimalPattern(pattern, places) {
  return pattern.split(';').map(section => {
    const match = /^(.*?[#0,]+)(?:\.([#0]+))?(.*)$/.exec(section);
    if (!match) return section;
    return match[1] + '.' + '0'.repeat(places) + match[3];
  }).join(';');
}

function tickLabels(ticks, divisor, pattern, date1904) {
  const unit = divisor > 0 ? divisor : 1;
  const values = ticks.map(t => t / unit);
  const labels = values.map(v => String(numberLabel(v, pattern, date1904)));
  if (labels.length < 2 || new Set(labels).size === labels.length) return labels;
  const existing = pattern ? (pattern.match(/\.([#0]+)/) || [])[1]?.length || 0 : 0;
  for (let places = existing + 1; places <= existing + 8; places++) {
    const refined = decimalPattern(pattern || '0', places);
    const next = values.map(v => String(numberLabel(v, refined, date1904)));
    if (new Set(next).size === next.length) return next;
  }
  return values.map(v => String(+v.toPrecision(12)));
}

// A date axis has a slot for each calendar unit, including days with no
// observations. Keep calendar months distinct from fixed 30-day intervals.
function calendarAxis(dates, axis, date1904, between) {
  const valid = dates.filter(Number.isFinite);
  const first = axis.min ?? Math.min(...valid), last = axis.max ?? Math.max(...valid);
  const parts = n => SSF.parse_date_code(n, { date1904 });
  if (!valid.length || last < first || !parts(first) || !parts(last)) return null;
  const unit = axis.baseUnit || 'days';
  const index = n => {
    if (unit === 'days') return n;
    const d = Number.isFinite(n) && parts(n);
    return !d ? NaN : unit === 'years' ? d.y : d.y*12 + d.m-1;
  };
  const start = index(first), span = index(last)-start;
  const slots = span + (between || !span ? 1 : 0);
  const ratio = n => (index(n)-start+(slots-span)/2)/slots;
  function ticks(capacity) {
    const stepUnit = axis.timeUnit || unit;
    const units = stepUnit === 'days' ? last-first :
      (parts(last).y-parts(first).y)*(stepUnit === 'months' ? 12 : 1) +
      (stepUnit === 'months' ? parts(last).m-parts(first).m : 0);
    const raw = units / Math.max(1, capacity);
    const steps = stepUnit === 'days' ? [1,2,7,14,28,56,91,182,365] : [1,2,3,6,12,24,60,120];
    const step = axis.step > 0 ? Math.max(1, Math.round(axis.step)) : steps.find(s => s >= raw) || Math.ceil(raw);
    const d = parts(first);
    const output = [];
    for (let i = 0; i < 512; i++) {
      let tick = first + i*step;
      if (stepUnit !== 'days') {
        const month = d.m-1 + i*step*(stepUnit === 'years' ? 12 : 1);
        const day = Math.min(d.d, new Date(Date.UTC(d.y, month+1, 0)).getUTCDate());
        tick = first + (Date.UTC(d.y,month,day)-Date.UTC(d.y,d.m-1,d.d))/86400000;
        if (!date1904 && first < 60 && tick >= 60) tick++;
      }
      if (!Number.isFinite(tick) || tick > last) break;
      output.push(tick);
    }
    return output;
  }
  return { ratio, slots, ticks };
}

// Smooth each continuous run independently. Weight tangents by chord length
// so closely spaced scatter points don't acquire long control handles.
function linePath(points, smooth) {
  const xy = ([x,y]) => round(x)+' '+round(y);
  const distance = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]);
  const handle = (a,b,c,segment) => {
    const weight = segment / (3 * (distance(a,b)+distance(b,c) || 1));
    return xy([b[0]+(c[0]-a[0])*weight, b[1]+(c[1]-a[1])*weight]);
  };
  return points.map((p,i) => {
    if (!i) return 'M'+xy(p);
    if (!smooth || points.length < 3) return 'L'+xy(p);
    const prev = points[i-1], segment = distance(prev,p);
    return 'C'+handle(points[i-2] || prev, prev, p, segment)+' '+
      handle(points[i+1] || p, p, prev, segment)+' '+xy(p);
  }).join(' ');
}

function strokeStyle(style, color, fallback) {
  const width = Math.min(60, style?.width || fallback);
  const dash = Array.isArray(style?.dash) ? ' stroke-dasharray="' + style.dash.map(n => round(n*width)).join(' ') + '"' : '';
  return 'stroke="' + (style?.color || color) + '" stroke-width="' + width + '"' + dash;
}

function pointSymbol(symbol, x, y, r, fill, tip) {
  const coords = tip ? ' data-x="' + x + '" data-y="' + y + '"' : '';
  const paths = {
    square: 'M-1 -1H1V1H-1Z', diamond: 'M0 -1L1 0 0 1 -1 0Z',
    triangle: 'M0 -1L1 1H-1Z', plus: 'M-1 0H1M0 -1V1',
    x: 'M-1 -1L1 1M-1 1L1 -1', star: 'M-1 -1L1 1M-1 1L1 -1M0 -1V1',
    dash: 'M-1 0H1', dot: 'M-.4 0H.4',
  };
  if (!Object.hasOwn(paths, symbol)) return '<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="' + fill + '"' + coords + '>' + tip + '</circle>';
  return '<path transform="translate(' + x + ' ' + y + ') scale(' + r + ')" d="' + paths[symbol] +
    '" stroke="' + fill + '" stroke-width=".22" fill="' + (paths[symbol].endsWith('Z') ? fill : 'none') + '"' + coords + '>' + tip + '</path>';
}

// Compute intervals in data units before scaling. Statistics use the sample SD.
function intervals(series, row, horizontal, stack, totals) {
  return (series.errors || []).map(error => {
    const alongX = error.direction ? error.direction === 'x' : horizontal;
    const coords = alongX && series.x ? row.map((_,i) => numeric(series.x.get(i))) : row;
    const sample = coords.filter(Number.isFinite);
    const mean = sample.reduce((a,b)=>a+b,0)/sample.length;
    const sd = Math.sqrt(sample.reduce((sum,n)=>sum+(n-mean)**2,0)/(sample.length-1));
    const bounds = coords.map((v,i) => {
      const length = key => {
        if (error.side && error.side !== 'both' && error.side !== key) return 0;
        switch (error.type) {
          case 'fixedVal': return error.amount;
          case 'percentage': return Math.abs(v)*error.amount/100;
          case 'cust': return numeric(error[key].get(i));
          case 'stdDev': return sd*error.amount;
          case 'stdErr': return sd/Math.sqrt(sample.length);
          default: return NaN;
        }
      };
      const center = stack?.[i]?.[1] ?? v;
      const divisor = totals?.[i] || 1;
      return [center-length('minus')/divisor,center+length('plus')/divisor];
    });
    return { ...error, alongX, bounds };
  });
}

function chartSvg(model) {
  const { kind, series, categories, count, title, palette, axes, legend, horizontal, grouping, vary } = model;
  const format = (n, pattern) => numberLabel(n, pattern, model.date1904);
  const category = model.category || {};
  const pie = kind === 'pieChart' || kind === 'doughnutChart';
  const scatter = kind === 'scatterChart';
  const bars = kind === 'barChart';
  const stacked = grouping === 'stacked' || grouping === 'percentStacked';
  const percent = grouping === 'percentStacked';
  if (!count || !series.length || (pie && series.length > 1) || (stacked && !bars)) return '';
  const w = 600, h = Math.round(w * model.aspect);
  if (h < 120 || h > 1500) return '';
  const font = Math.min(36, h/10, Math.max(12, model.font || 16));
  const out = [];
  function text(x, y, value, anchor = 'middle', size = font, bold = false) {
    out.push(`<text x="${round(x)}" y="${round(y)}" text-anchor="${anchor}" font-size="${round(size)}" font-weight="${bold ? 600 : 400}" fill="#242424">${esc(value)}</text>`);
  }
  function line(x1, y1, x2, y2, color = '#c4c9d0') {
    out.push(`<line x1="${round(x1)}" y1="${round(y1)}" x2="${round(x2)}" y2="${round(y2)}" stroke="${color}" stroke-width="1.4"/>`);
  }
  const color = (s, i) => s.colors.get(i) || ((pie || vary) && !s.color ? palette[i % palette.length] : s.color || palette[s.index % palette.length]);
  const automatic = ['diamond', 'square', 'triangle', 'x', 'star', 'circle', 'plus', 'dash'];
  const symbol = s => !s.symbol || s.symbol === 'auto' ? automatic[s.index % automatic.length] : s.symbol;
  const names = Array.from({length: count}, (_, i) => {
    const raw = categories.get(i);
    return category.format && Number.isFinite(numeric(raw)) ? format(+raw, category.format) : raw ?? String(i+1);
  });
  const order = stacked && !horizontal ? [...series].reverse() : series;
  const entries = pie ? names : order.map(s => s.name ?? '');
  function dataLabel(s,i,v,fraction) {
    const o = {...s.labelOptions,...s.overrides?.get(i)};
    const label = o.delete ? '' : o.text ?? [
      o.showSerName && s.name, (o.showCatName ?? s.category) && (scatter ? s.x?.get(i) : names[i]),
      (o.showVal ?? s.labels) && format(v/(axes[scatter?1:0]?.divisor || 1),o.format || s.format),
      fraction != null && (o.showPercent ?? s.percent) && format(fraction,o.format || '0%'),
    ].filter(t=>t || t===0).join(o.separator ?? ', ');
    return {label,pos:o.pos};
  }
  const heading = title || (!model.noTitle && series.length === 1 ? series[0].name : '');
  let left = 12, right = w - 14, top = 14, bottom = h - 12;
  if (heading) {
    text(w/2, font*1.35, heading, 'middle', Math.min(font*1.25, 530/heading.length), true);
    top += font*1.6;
  }
  const occupied = [];
  const pending = [];
  function placeLabel(x, y, value, size = font*.75) {
    const span = Math.max(1, [...value].reduce((n,c)=>n+(c.charCodeAt(0)>255 ? 1 : .62),0))*size;
    for (const delta of [0,-1,1,-2,2]) {
      const cy = y + delta*size*1.2;
      const box = [x-span/2-2,cy-size,x+span/2+2,cy+size*.3];
      if (box[0] < left || box[2] > right || box[1] < top-font*.55 || box[3] > bottom) continue;
      if (occupied.some(b => b[0]<box[2] && b[2]>box[0] && b[1]<box[3] && b[3]>box[1])) continue;
      occupied.push(box);
      text(x,cy,value,'middle',size);
      return;
    }
  }
  const legends = [];
  if (legend) {
    const side = legend === 'r' || legend === 'l' || legend === 'tr';
    const item = Math.min(font*1.05, (side ? bottom-top : w) / entries.length / (side ? 1.6 : 5));
    if (item < 6) return '';
    const charWidth = name => /[^\x00-\x7f]/.test(name) ? 1 : .6;
    const span = Math.min(185, Math.max(...entries.map(n => n.length*charWidth(n) + 1.8)) * item);
    const available = side ? span-item*1.5 : w/entries.length*.8-item*1.5;
    const wrap = side && (bottom-top) >= entries.length*item*2.7;
    const rows = entries.map(name => {
      const chars = Array.from(name);
      const limit = Math.max(3, Math.floor(available / (item*charWidth(name))));
      const lines = [];
      if (wrap && chars.length > limit) {
        const space = chars.lastIndexOf(' ',limit);
        lines.push(chars.splice(0, space > limit*.5 ? space : limit).join(''));
      }
      if (chars.length > limit && chars[0] === ' ') chars.shift();
      const half = Math.floor(limit/2);
      lines.push(chars.length > limit ? chars.slice(0,half).join('')+'…'+chars.slice(half+1-limit).join('') : chars.join('').trimStart());
      return lines;
    });
    let rowY = (top+bottom-rows.reduce((n,r)=>n+r.length*1.2+.3,0)*item)/2 + item;
    if (side && legend === 'l') left += span;
    else if (side) right -= span;
    else if (legend === 't') top += item*1.8;
    else bottom -= item*1.8;
    const start = out.length;
    entries.forEach((name, i) => {
      const x = side ? (legend === 'l' ? 8 : right+8) : (i+.1)*w/entries.length;
      const y = side ? rowY : legend === 't' ? top-item : h-10;
      const lines = rows[i];
      rowY += (lines.length*1.2+.3)*item;
      out.push('<g class="legend-entry"><title>'+esc(name)+'</title>');
      const s = pie ? series[0] : order[i];
      const fill = pie ? color(s, i) : s.color || palette[s.index % palette.length];
      if (pie || bars) out.push(`<rect x="${x}" y="${y-item*.75}" width="${item}" height="${item*.75}" fill="${fill}"/>`);
      else {
        if (s.line) out.push(`<path d="M${x} ${y-item*.35}h${item}" ${strokeStyle(s.stroke,fill,3)}/>`);
        if (s.marker) out.push(pointSymbol(symbol(s),x+item/2,y-item*.35,item*.24,s.markerColor || fill,''));
      }
      lines.forEach((label,j) => text(x+item*1.3, y+j*item*1.2, label, 'start', Math.min(item, available/Math.max(1,label.length*charWidth(label)))));
      out.push('</g>');
      occupied.push([x,y-item,x+available+item*1.5,y+item*(lines.length*1.2-.95)]);
    });
    legends.push(...out.splice(start));
    // Only circular plots have a predictable empty margin for an overlay.
    if (model.overlay && pie && side && span <= w*.17) {
      if (legend === 'l') left -= span;
      else right += span;
    }
  }
  const rows = series.map(s => names.map((_,i) => numeric(s.values?.get(i))));
  const valid = rows.flat().filter(Number.isFinite);
  if (!valid.length || valid.some(v => Math.abs(v) > 1e100)) return '';
  if (pie) {
    const row = rows[0], s = series[0];
    const total = valid.reduce((sum,v) => sum + Math.abs(v), 0);
    if (!total) return '';
    const cx = (left+right)/2, cy = (top+bottom)/2 + font*.25;
    const radius = Math.min(right-left,bottom-top)*.41;
    const inner = kind === 'doughnutChart' ? radius * Math.max(.1, Math.min(.9, model.hole/100)) : 0;
    let angle = (model.angle - 90)*Math.PI/180;
    const pos = (r,a) => [round(cx + r*Math.cos(a)), round(cy + r*Math.sin(a))];
    row.forEach((value,i) => {
      if (!Number.isFinite(value) || !value) return;
      const fraction = Math.abs(value)/total, end = angle + fraction*Math.PI*2;
      const mid = (angle+end)/2;
      const arc = (r,a,b,d) => `A${r} ${r} 0 0 ${d} ${pos(r,a)} A${r} ${r} 0 0 ${d} ${pos(r,b)}`;
      const path = 'M'+pos(radius,angle)+arc(radius,mid,end,1)+(inner ? 'L'+pos(inner,end)+arc(inner,mid,angle,0) : 'L'+pos(0,0))+'Z';
      out.push(`<path d="${path}" fill="${color(s,i)}" stroke="white"><title>${esc(names[i])} ${value}</title></path>`);
      const {label,pos:position} = dataLabel(s,i,value,fraction);
      if (label) {
        const [x,y] = pos(position==='outEnd' ? radius*1.1 : position==='ctr' || inner ? (inner+radius)/2 : radius*.8,mid);
        pending.push([x,y+font*.32,label,font]);
      }
      angle = end;
    });
  } else {
    const sums = names.map((_,i) => rows.reduce((n,row) => n + (Math.abs(row[i]) || 0), 0));
    const positive = names.map(()=>0), negative = names.map(()=>0);
    const ranges = rows.map(row => row.map((value,i) => {
      if (!Number.isFinite(value)) return null;
      const v = percent ? value/(sums[i] || 1) : value;
      const offsets = v < 0 ? negative : positive;
      const start = stacked ? offsets[i] : 0;
      offsets[i] = start+v;
      return [start,start+v];
    }));
    const axis = axes[scatter ? 1 : 0] || {};
    const xAxis = scatter ? axes[0] || {} : category;
    const trends = [];
    for (const [j,s] of series.entries()) {
      for (const spec of s.trends || []) {
        if (spec.style.hidden) continue;
        const samples=rows[j].map((y,i)=>[scatter ? numeric(s.x?.get(i)) : category.date ? numeric(categories.get(i)) : i+1,y])
          .filter(pair=>pair.every(Number.isFinite));
        const fit=trendFit(spec,samples);
        if (!fit) return '';
        trends.push({...fit,style:spec.style,color:color(s,-1)});
      }
    }
    const errors = series.map((s,j) => intervals(s, rows[j], horizontal, stacked ? ranges[j] : null, percent ? sums : null));
    const limits = alongX => errors.flat().filter(err => err.alongX === alongX)
      .flatMap(err => err.bounds.flat()).filter(Number.isFinite);
    const vScale = scale((stacked ? positive.concat(negative) : valid).concat(limits(horizontal),trends.flatMap(t=>t.points.map(p=>p[1]))),
      {...axis, percent, intervals: horizontal ? 3 : 8}, true);
    const xs = scatter ? series.flatMap(s => [...(s.x?.values?.() || [])].map(numeric)).filter(Number.isFinite).concat(limits(true)) : [];
    const xScale = scatter && xs.length ? scale(xs.concat(trends.flatMap(t=>t.points.map(p=>p[0]))), {...xAxis, intervals:5}, true) : null;
    if (!vScale || (scatter && !xScale)) return '';
    const dates = category.date && !scatter ? names.map((_,i)=>numeric(categories.get(i))) : [];
    const between = bars || axis.crossBetween !== 'midCat';
    const calendar = dates.length ? calendarAxis(dates,category,model.date1904,between) : null;
    if (dates.length && !calendar) return '';
    const pattern = percent ? '0%' : axis.format || series[0].sourceFormat;
    const titleFor = a=>{
      if (a.hidden) return '';
      const unit = a.unitLabel?.trim() || (a.divisor > 0 && a.divisor !== 1 ? '×'+a.divisor : '');
      return [a.title,unit].filter(Boolean).join(' · ');
    };
    const xTitle = titleFor(horizontal ? axis : xAxis);
    const yTitle = titleFor(horizontal ? xAxis : axis);
    const vTickLabels = tickLabels(vScale.ticks, axis.divisor || 1, pattern, model.date1904);
    const tickText = (t,i)=>vTickLabels[i];
    if (xTitle) bottom -= font*1.45;
    if (yTitle) left += font*1.45;
    const labels = horizontal ? names : vTickLabels;
    const labelSpace = Math.min(155, Math.max(...labels.map(n=>String(n).length))*font*.55+font*.9);
    // Crossing settings refer to the position on this scale of the other axis.
    function crossing(scale, spec) {
      if (spec.crossesAt == null && (spec.crosses === 'min' || spec.crosses === 'max')) {
        return Number((spec.crosses === 'max') !== !!spec.reverse);
      }
      const ratio = scale.ratio(spec.crossesAt ?? (spec.log ? 1 : 0));
      return Number.isFinite(ratio) ? Math.max(0, Math.min(1,ratio)) : 0;
    }
    const cross = crossing(vScale,axis);
    const labelAt = xAxis.tickPosition === 'low' ? 0 : xAxis.tickPosition === 'high' ? 1 : cross;
    const labelRight = horizontal && labelAt === 1;
    left += labelRight ? font*1.45 : labelSpace;
    if (horizontal) right -= labelRight ? labelSpace : font*1.45;
    bottom -= font*(!horizontal && labelAt > .15 && !xTitle ? .5 : 1.9);
    if (!horizontal && labelAt === 1) top += font*1.4;
    top += font*(heading ? 1.2 : .4);
    if (bottom-top < 28) return '';
    // Keep equations outside the data viewport, including when every point
    // has a label. Bound the space used by charts with many fitted series.
    const equations = trends.filter(t=>t.label);
    if (equations.length) {
      const row = Math.min(font*1.2,(bottom-top-28)*.4/equations.length);
      for (const {label} of equations) {
        const size = Math.min(row*.66,(right-left)/(label.length*.66+1));
        if (size >= 6) text((left+right)/2,top+row*.55,label,'middle',size);
        top += row;
      }
    }
    const width = right-left, height = bottom-top;
    const px = t => left+width*t, py = t => bottom-height*t;
    const valuePos = n => (horizontal ? px : py)(vScale.ratio(n));
    const barPos = n => (horizontal ? px : py)(axis.log && n <= 0 ? Number(axis.reverse || false) : Math.max(0, Math.min(1,vScale.ratio(n))));
    if (xTitle) text((left+right)/2, bottom+font*2.9, xTitle, 'middle', Math.min(font,width/xTitle.length));
    if (yTitle) {
      out.push('<g transform="translate(' + (left - (labelRight ? font*1.45 : labelSpace) - 4) + ' ' + (top+bottom)/2 + ') rotate(-90)">');
      text(0,0,yTitle,'middle',Math.min(font,height/yTitle.length));
      out.push('</g>');
    }
    function grid(style, vertical, pos, minor=false) {
      if (!style || style.hidden) return;
      const path = vertical ? 'M'+pos+' '+top+'V'+bottom : 'M'+left+' '+pos+'H'+right;
      out.push('<path class="'+(minor?'minor-grid':'grid')+'" d="'+path+'" '+strokeStyle(style,minor?'#aaa':'#333',minor ? .7 : 1) + '/>');
    }
    function subdivisions(spec,scale,vertical) {
      if (!spec.minor || spec.minor.hidden || scale.thinned) return;
      const ticks=scale.ticks;
      for (let i=1;i<ticks.length;i++) {
        const a=ticks[i-1], b=ticks[i];
        const step=spec.log ? a : spec.minorStep>0 ? spec.minorStep : (b-a)/5;
        for (let j=1;j<100 && j*step<(b-a)*.999999;j++) {
          grid(spec.minor,vertical,(vertical?px:py)(scale.ratio(a+j*step)),true);
        }
      }
    }
    subdivisions(axis,vScale,horizontal);
    if (scatter) subdivisions(xAxis,xScale,true);
    const categoryPos = t => (horizontal ? py : px)(model.reverse ? 1-t : t);
    const ordinal = i => between || count === 1 ? (i+.5)/count : i/(count-1);
    const cat = (i,s) => scatter ? px(xScale.ratio(numeric(s.x?.get(i)))) :
      categoryPos(calendar ? calendar.ratio(dates[i]) : ordinal(i));
    const labelY = labelAt === 1 ? top-font*.5 : py(labelAt)+font*1.4;
    const tickStride = (ticks, span, size) => Math.max(1, Math.ceil((ticks.length-1)*size/span));
    const stepY = tickStride(vScale.ticks, horizontal ? width : height, font*(horizontal ? Math.max(...vTickLabels.map(label=>label.length))*.6+.6 : 1.25));
    const showTick = (i, step, last) => i === last || (i % step === 0 && (i === 0 || last-i >= step));
    for (const [index,tick] of vScale.ticks.entries()) {
      const pos = valuePos(tick);
      grid(axis.grid, horizontal, pos);
      if (axis.hidden || axis.tickPosition === 'none' || !showTick(index,stepY,vScale.ticks.length-1)) continue;
      if (horizontal) { text(pos,bottom+font*1.25,tickText(tick,index)); }
      else { text((scatter && axis.tickPosition!=='low' ? px(crossing(xScale,xAxis)) : left)-9,pos+font*.33,tickText(tick,index),'end'); }
    }
    const intersection = category.crossesAt == null ? (category.crosses === 'max' ? 1 : 0)
      : calendar ? calendar.ratio(category.crossesAt)
      : (category.crossesAt-1)/(between ? count : Math.max(1,count-1));
    const other = scatter ? px(crossing(xScale,xAxis)) : categoryPos(Math.max(0,Math.min(1,intersection || 0)));
    const vertical = horizontal ? px(cross) : other, baseline = horizontal ? other : py(cross);
    if (!(horizontal ? xAxis : axis).hidden) line(vertical,top,vertical,bottom,'#444');
    if (!(horizontal ? axis : xAxis).hidden) line(left,baseline,right,baseline,'#444');
    const categoryLabels = [];
    if (scatter) {
      const ticks = tickLabels(xScale.ticks, xAxis.divisor || 1, xAxis.format, model.date1904);
      const step = tickStride(ticks,width,font*(1 + Math.max(...ticks.map(t=>t.length))*.65));
      xScale.ticks.forEach((tick,i) => {
        const x = px(xScale.ratio(tick));
        grid(xAxis.grid, true, x);
        if (xAxis.hidden) return;
        if (xAxis.tickPosition !== 'none' && showTick(i,step,ticks.length-1)) categoryLabels.push([x,labelY,ticks[i], x < left+1 ? 'start' : x > right-1 ? 'end' : 'middle']);
      });
    } else {
      const step = Math.ceil(count*font*(horizontal ? 1.3 : 2.5)/(horizontal ? height : width));
      const capacity = Math.max(1, Math.floor((horizontal ? height : width) /
        (font*(horizontal ? 1.4 : Math.max(3, ...names.map(n=>String(n).length*.65)) + .9))));
      const ticks = calendar ? calendar.ticks(capacity) : names;
      let previous = -Infinity, lastHalf = 0;
      ticks.forEach((tick,i) => {
        const pos = calendar ? categoryPos(calendar.ratio(tick)) : cat(i);
        if (!Number.isFinite(pos) || pos < (horizontal ? top : left) || pos > (horizontal ? bottom : right)) return;
        grid(category.grid,!horizontal,pos);
        if (category.hidden) return;
        if (category.tickPosition === 'none' || (!calendar && i % step)) return;
        const name = calendar ? format(tick,category.format) : String(tick);
        const size = calendar ? font : Math.min(font,width*step/count/Math.max(1,name.length));
        const half = horizontal ? font*.5 : name.length*size*(/[^\x00-\x7f]/.test(name) ? .5 : .32);
        const center = horizontal ? pos : Math.max(half,Math.min(w-half,pos));
        if (calendar && Math.abs(center-previous) < lastHalf+half+font*.3) return;
        previous = center;
        lastHalf = half;
        if (horizontal) {
          categoryLabels.push([px(labelAt)+(labelRight ? 8 : -8),pos+font*.3,name,labelRight ? 'start' : 'end',Math.min(font,(labelSpace-8)/Math.max(1,name.length))]);
        } else {
          categoryLabels.push([center,labelY,name,'middle',size]);
        }
      });
    }
    const slots = bars && !stacked ? series.length : 1;
    const size = (horizontal ? height : width)/(calendar ? calendar.slots : count)/(slots+model.gap/100);
    let drawn = false;
    const dataLabels = [];
    // A nested viewport clips line segments at their actual intersections.
    // Markers and labels for out-of-range samples are omitted separately.
    out.push(`<g class="plot"><svg x="${left}" y="${top}" width="${width}" height="${height}" viewBox="${left} ${top} ${width} ${height}" overflow="hidden">`);
    const errorPaths = [], markers = [];
    function drawError(err, i, x, y) {
      if (err.style?.hidden) return;
      const [lo, hi] = err.bounds[i];
      const map = err.alongX && scatter ? n=>px(xScale.ratio(n)) : valuePos;
      const logAxis = err.alongX && scatter ? xAxis.log : axis.log;
      // A logarithmic interval may cross zero. Clip the lower stem without
      // drawing a cap that would imply a measured value on the axis boundary.
      const clipped = logAxis && lo <= 0 && hi > 0;
      const a = clipped ? map(Number.MIN_VALUE) : map(lo), b = map(hi);
      if (!Number.isFinite(a+b)) return;
      const cap = font*.18;
      const point = (p,d=0) => err.alongX ? round(p)+' '+round(y+d) : round(x+d)+' '+round(p);
      let path = 'M'+point(a)+'L'+point(b);
      if (err.capped) {
        if (!clipped && err.side !== 'plus') path += 'M'+point(a,-cap)+'L'+point(a,cap);
        if (err.side !== 'minus') path += 'M'+point(b,-cap)+'L'+point(b,cap);
      }
      errorPaths.push('<path class="error-bar" d="'+path+'" fill="none" '+strokeStyle(err.style,'#333',1.7) + '/>');
    }
    series.forEach((s,j) => {
      const runs = [[]], marks = [];
      ranges[j].forEach((range,i) => {
        const c = cat(i,s);
        if (!range || !Number.isFinite(c) || !Number.isFinite(valuePos(range[1]))) {
          if (!model.span && runs.at(-1).length) runs.push([]);
          return;
        }
        const [a,b] = range, start = barPos(a), end = bars ? barPos(b) : valuePos(b);
        const offset = slots === 1 ? c : c + (j-(slots-1)/2)*size;
        const x = horizontal ? end : offset, y = horizontal ? offset : end;
        const visible = c >= (horizontal ? top : left) && c <= (horizontal ? bottom : right)
          && vScale.ratio(b) >= -1e-10 && vScale.ratio(b) <= 1+1e-10;
        const tip = `<title>${esc(s.name)} ${esc(scatter ? s.x.get(i) : names[i])} · ${rows[j][i]}</title>`;
        if (bars) {
          if (start === end && !visible) return;
          const rect = horizontal ? [Math.min(start,end),y-size/2,Math.abs(start-end),size] : [x-size/2,Math.min(start,end),size,Math.abs(start-end)];
          const invert = s.invert && b<a && !s.colors.has(i);
          marks.push(`<rect x="${rect[0]}" y="${rect[1]}" width="${rect[2]}" height="${rect[3]}" fill="${invert ? s.inverseColor || '#fff' : color(s,i)}"${invert ? ' stroke="#222"' : ''}>${tip}</rect>`);
        } else {
          runs.at(-1).push([x,y]);
          // Keep isolated samples visible when a missing neighbour breaks the line.
          const isolated = !ranges[j][i-1] && !ranges[j][i+1];
          if (visible && (s.marker || isolated)) markers.push(pointSymbol(symbol(s), x,y, Math.min(font,s.markerSize/2 || font*.23),s.markerColor || color(s,i),tip));
        }
        drawn = true;
        if (!visible) return;
        for (const err of errors[j]) drawError(err,i,x,y);
        const {label,pos} = dataLabel(s,i,rows[j][i]);
        if (label) {
          const dx = font*(.32*label.length+.4), dy=font*.85;
          let lx=x, ly=y+font*.25;
          if (bars && (!pos && (horizontal || stacked) || ['ctr','inEnd','inBase','outEnd'].includes(pos))) {
            const delta=Math.sign(end-start)*(horizontal?dx:dy);
            const p=pos==='inBase'?start+delta:pos==='inEnd'?end-delta:pos==='outEnd'?end+delta:(start+end)/2;
            if (horizontal) lx=p; else ly=p+font*.25;
          } else if (pos==='l' || pos==='r') lx+=pos==='l'?-dx:dx;
          else if (pos!=='ctr') ly+=pos==='b'?dy:-dy;
          dataLabels.push([lx,ly,label]);
        }
      });
      if (!bars && s.line) out.push(`<path d="${runs.map(run=>linePath(run,s.smooth)).join(' ')}" ${strokeStyle(s.stroke,color(s,-1),3)} fill="none"/>`);
      out.push(...marks);
    });
    for (const t of trends) {
      const coords=t.points.map(([v,y])=>{
        const c=scatter?px(xScale.ratio(v)):categoryPos(calendar?calendar.ratio(v):ordinal(v-1));
        return horizontal?[valuePos(y),c]:[c,valuePos(y)];
      }).filter(pair=>pair.every(Number.isFinite));
      if (coords.length<2) return '';
      out.push('<path class="trendline" d="'+linePath(coords,false)+'" fill="none" '+strokeStyle(t.style,t.color,2) + '>' +
        (t.label ? '<title>'+esc(t.label)+'</title>' : '')+'</path>');
    }
    // The center determines visibility. A point on the boundary still has a full symbol.
    out.push(...errorPaths, '</svg>', ...markers, '</g>');
    if (!drawn) return '';
    for (const label of categoryLabels) text(...label);
    pending.push(...dataLabels);
  }
  for (const label of pending) placeLabel(...label);
  out.push(...legends);
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${esc(heading || kind)}" width="100%" height="100%" viewBox="0 0 ${w} ${h}" style="display:block;font-family:Calibri,Arial,sans-serif">${out.join('')}</svg>`;
}

module.exports = { chartSvg };
