'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('dense ticks preserve the plot and scaled axes always identify their multiplier', () => {
  for (const step of [1, 1e-9]) {
    const axis = {min:0,max:100,step,grid:{},minor:{},minorStep:step/2};
    const svg = renderLine([0,50,100],{}, {axes:[axis]});
    const ys = [...svg.matchAll(/data-y="([^"]+)"/g)].map(m=>Number(m[1]));
    assert.equal(ys.length,3);
    assert.ok(Math.abs(ys[0]+ys[2]-2*ys[1])<.001);
    assert.match(svg,/>100<\/text>/);
    assert.ok((svg.match(/class="grid"/g)||[]).length<=11);
    assert.doesNotMatch(svg,/minor-grid/);
  }
  const render = unitLabel=>renderLine([1000,2000],{}, {axes:[{divisor:1000,unitLabel}]});
  assert.match(render(null),/>×1000</);
  assert.match(render('千'),/>千</);
  assert.doesNotMatch(render('千'),/×1000/);
});

test('thinned ticks crossing zero keep a zero label, and scaled ticks stay distinct', () => {
  const crossing = renderLine([-30,40],{}, {axes:[{min:-35,max:65,step:1,grid:{}}]});
  assert.match(crossing,/>0<\/text>/);
  const labels = [...crossing.matchAll(/<text x="[^"]+" y="[^"]+" text-anchor="end"[^>]*>(-?[\d.,]+)<\/text>/g)]
    .map(m=>Number(m[1].replace(/,/g,'')));
  assert.ok(labels.length > 2);
  assert.ok(labels.some(v=>v === 0));

  const scaled = renderLine([0,500],{}, {axes:[{min:0,max:500,step:100,divisor:1000,format:'0'}]});
  const ticks = [...scaled.matchAll(/<text x="[^"]+" y="[^"]+" text-anchor="end"[^>]*>([\d.]+)<\/text>/g)]
    .map(m=>m[1]);
  assert.equal(new Set(ticks).size,ticks.length);
  assert.ok(ticks.includes('0.0') && ticks.includes('0.5'));
});

test('multiple fit equations sit above the plot and its point labels', () => {
  const trend = {type:'linear',style:{},forward:0,backward:0,equation:true,r2:true};
  const svg=renderLine([9,10,8,10],{labels:true,trends:[trend,{...trend,type:'poly',order:2}]});
  const top=Number(svg.match(/class="plot"><svg x="[^"]+" y="([^"]+)"/)[1]);
  const ys=[...svg.matchAll(/<text x="[^"]+" y="([^"]+)" [^>]+>y = /g)].map(m=>Number(m[1]));
  assert.equal(ys.length,2);
  assert.ok(ys[0]<ys[1] && ys[1]<top);
});

test('cached fits render all six trend types and reject singular models', () => {
  function fit(type,values) {
    const trend = {type,style:{},forward:0,backward:0,period:2,order:2,equation:true,r2:true};
    return renderLine(values,{trends:[trend]});
  }
  for (const [type,fn] of [['linear',x=>2*x+1],['log',x=>Math.log(x)+1],
    ['exp',x=>2**x],['power',x=>x**3],['poly',x=>x*x+1]]) {
    const svg=fit(type,[1,2,3,4,5].map(fn));
    assert.match(svg,/class="trendline"/);
    assert.match(svg,/R² = 1</);
  }
  assert.match(fit('movingAvg',[2,4,6]),/class="trendline"/);
  assert.equal(fit('poly',[1,2]),'');
});

test('incomplete cached scatter data degrades safely instead of throwing', () => {
  const { chartSvg } = require('../src/main/slide-chart');
  const series = {
    index: 0, name: 'A', line: true, marker: true, colors: new Map(),
    values: new Map([[0, 1], [1, 2]]),
  };
  const render = () => chartSvg({
    kind: 'scatterChart', series, count: 2, axes: [{}, {}], category: {},
    categories: new Map(), palette: ['#123456'], aspect: .7, font: 18, gap: 150,
  });
  assert.doesNotThrow(render);
  const svg = render();
  assert.equal(typeof svg, 'string');
  if (svg) assert.doesNotMatch(svg, /NaN|Infinity/);
  assert.equal(svg, '');
});

test('chart positions, clipped segments, log errors, dates and label formatting', () => {
  const { chartSvg } = require('../src/main/slide-chart');
  const map = values => new Map(values.map((v,i) => [i,v]));
  const make = (extra = {}) => ({
    index: 0, name: 'Test', marker: true, line: true, colors: new Map(),
    values: map([1,10,100]), x: map([1,10,100]), ...extra,
  });
  const log = { log: 10, min: 1, max: 100, grid: {} };
  const render = (series, extra = {}) => chartSvg({
    kind: 'scatterChart', series, count: 3, axes: [log,log], category: {},
    categories: new Map(), palette: ['#123456','#654321'], aspect: .7, font: 18,
    gap: 150, ...extra,
  });
  const pts = svg => [...svg.matchAll(/data-x="([^"]+)" data-y="([^"]+)"/g)].map(m=>[+m[1],+m[2]]);
  for (const kind of ['lineChart','scatterChart']) {
    const svg = render([make(),make({index:1})], {kind});
    const p = pts(svg);
    assert.equal(p.length,6);
    assert.deepEqual(p.slice(0,3),p.slice(3));
    for (const k of [0,1]) assert.ok(Math.abs(p[0][k]+p[2][k]-2*p[1][k]) < 1e-6);
    assert.match(svg,/class="grid"/);
  }
  const outside = render([make({values:map([1,1000,5])})]);
  assert.equal(pts(outside).length,2);
  assert.match(outside,/class="plot"><svg [^>]*overflow="hidden"/);
  assert.match(outside,/d="M[^"]+L[^"]+ -[0-9]/);
  const err = render([make({errors:[{type:'fixedVal',amount:1,direction:'y',capped:true}]})]);
  const p = pts(err);
  const middle = [...err.matchAll(/class="error-bar" d="M([\d.]+) ([\d.]+)L[\d.]+ ([\d.]+)/g)]
    .find(m => Math.abs(+m[1]-p[1][0]) < .001);
  const y = v => p[0][1]+Math.log10(v)*(p[1][1]-p[0][1]);
  assert.ok(Math.abs(+middle[2]-y(9)) < .001 && Math.abs(+middle[3]-y(11)) < .001);
  const dates = render([make({values:map([1234.5,1200,1100]),labels:true, format:'#,##0.00'})], {
    kind:'lineChart', categories:map([45292,45293,45296]), category:{date:true,format:'yyyy-mm-dd'},
    axes:[{min:0,max:1500,step:500,format:'0.00E+00'}],
  });
  assert.match(dates,/2024-01-01/);
  assert.match(dates,/1,234\.50/);
  assert.match(dates,/1\.50E\+03/);
  assert.doesNotMatch(dates,/class="grid"/);
  const [a,b,c] = pts(dates);
  assert.ok(Math.abs((c[0]-b[0])/(b[0]-a[0])-3) < .001);
  assert.match(render([make()], {category:{date:true,format:'yyyy-mm-dd'}, date1904:true,
    categories:map([0,1,2]), kind:'lineChart'}),/1904-01-01/);
});

function renderLine(values, series = {}, chart = {}) {
  const { chartSvg } = require('../src/main/slide-chart');
  return chartSvg({
    kind: 'lineChart', count: values.length, horizontal: false, axes: [{}],
    categories: new Map(), palette: ['#123456','#654321'], aspect: .7, font: 18, gap: 150,
    series: [{ index: 0, name: 'A', marker: true, line: true, colors: new Map(),
      values: new Map(values.entries()), ...series }],
    ...chart,
  });
}

test('calendar slots, leap-month ticks and reversed dates use the selected time unit', () => {
  const dates = [45322,45351,45382];
  const svg = renderLine([1,2,3], {}, {
    category: {date:true, format:'yyyy-mm-dd', baseUnit:'months', timeUnit:'months', step:1},
    categories: new Map(dates.entries()), reverse:true,
  });
  const xs = [...svg.matchAll(/data-x="([^"]+)"/g)].map(m=>+m[1]);
  assert.ok(xs[0] > xs[1] && Math.abs(xs[0]+xs[2]-2*xs[1])<.001);
  for (const date of ['2024-01-31','2024-02-29','2024-03-31']) assert.ok(svg.includes(date));
  const dense = renderLine([1,2,3], {}, {
    kind:'barChart', category:{date:true,format:'mm-dd',step:1},
    categories:new Map([45292,45293,45322].entries()),
  });
  assert.match(dense,/>01-01<\/text>/);
  assert.doesNotMatch(dense,/>01-02<\/text>/);
});

test('smooth curves preserve gaps, explicit spanning and straight two-point runs', () => {
  const values = [1,5,3,null,4,2];
  const path = svg => svg.match(/<path d="([^"]+)" stroke="#123456"/)[1];
  const smooth = path(renderLine(values, {smooth:true}));
  assert.match(smooth, /^M[^M]+C[^M]+C[^M]+M[^M]+L/);
  const joined = path(renderLine(values, {smooth:true}, {span:true}));
  assert.equal(joined.match(/C/g).length,4);
  assert.equal(joined.match(/M/g).length,1);
  assert.doesNotMatch(path(renderLine(values, {smooth:false})), /C/);
});

test('automatic zero and explicit axis crossings honor scale and orientation', () => {
  for (const [setting, fraction] of [[{},.5],[{crosses:'max'},0],[{crossesAt:.15},.25],
    [{crossesAt:.15, reverse:true},.75]]) {
    const svg = renderLine([-.3,0,.3], {}, {axes:[{min:-.3,max:.3,step:.1,...setting}]});
    assert.doesNotMatch(svg,/e-17/);
    assert.match(svg,/>0<\/text>/);
    const [,top,height] = svg.match(/<svg x="[^"]+" y="([^"]+)" width="[^"]+" height="([^"]+)"/);
    const line = [...svg.matchAll(/<line x1="[^"]+" y1="([^"]+)" x2="[^"]+" y2="([^"]+)"/g)].find(m=>m[1]===m[2]);
    assert.ok(Math.abs(+line[1]-(+top+fraction*height))<.001);
  }
});

test('negative horizontal stacks and percent stacks center errors on cumulative endpoints', () => {
  for (const percent of [false,true]) {
    const series = [-40,-20].map((value,index)=>({
      values:new Map([[0,value]]), index, colors:new Map(), name:String(index),
      errors:index ? [{type:'percentage',amount:25,direction:'x'}] : [],
    }));
    const limit = percent ? 2 : 100;
    const svg = renderLine([0], {}, {kind:'barChart', horizontal:true, series,
      grouping:percent ? 'percentStacked' : 'stacked', axes:[{min:-limit,max:0}]});
    const [,x,,width] = [...svg.matchAll(/<rect x="([^"]+)" y="([^"]+)" width="([^"]+)"/g)][1];
    const [,lo,hi] = svg.match(/class="error-bar" d="M([\d.]+) [\d.]+L([\d.]+)/);
    assert.ok(Math.abs((+lo + +hi)/2-x)<.001);
    assert.ok(Math.abs((hi-lo)-width/2)<.001);
  }
});
