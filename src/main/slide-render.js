'use strict';

// Renders DrawingML slides without scripts or network access. PowerPoint decks
// in the wild lean on group shapes, layout/master decoration, theme colours and
// text autofit, so those are resolved locally instead of dropping the content.

const path = require('node:path');
const { chartSvg } = require('./slide-chart');
const { renderOmml } = require('./omml');

const MAX_SLIDES = 100;
const MAX_SHAPES_PER_SLIDE = 900;
const MAX_PARAGRAPHS_PER_SHAPE = 200;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLUMNS = 40;
const MAX_GROUP_DEPTH = 8;

const children = (node, name) => Array.from(node?.childNodes || []).filter(item => item.nodeType === 1 && (!name || item.localName === name));
const descendants = (node, name) => Array.from(node?.getElementsByTagName('*') || []).filter(item => item.localName === name);
const first = (node, name) => descendants(node, name)[0];
const child = (node, name) => children(node, name)[0];
// reader.xml() hands back the Document, so direct-child lookups need its root.
const rootOf = node => (node && node.nodeType === 9 ? node.documentElement : node);
const attr = (node, name) => node?.getAttribute(name) ?? '';
const has = (node, name) => node?.getAttribute(name) !== null && node?.getAttribute(name) !== undefined;
const number = (value, fallback = 0) => Number.isFinite(Number(value)) && value !== '' && value !== null && value !== undefined ? Number(value) : fallback;
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const flag = (value, fallback = false) => value === '' || value === null || value === undefined
  ? fallback : !['0', 'false', 'off'].includes(String(value).toLowerCase());
const round = value => Math.round(value * 10000) / 10000;

// DrawingML preset dashes are defined in multiples of the line width.
const DASH_PATTERNS = {
  dash: [4, 3], dashDot: [4, 3, 1, 3], dot: [1, 3], lgDash: [8, 3],
  lgDashDot: [8, 3, 1, 3], lgDashDotDot: [8, 3, 1, 3, 1, 3], sysDash: [3, 1],
  sysDashDot: [3, 1, 1, 1], sysDashDotDot: [3, 1, 1, 1, 1, 1], sysDot: [1, 1],
};

function dashValue(line) {
  const preset = attr(child(line, 'prstDash'), 'val');
  if (DASH_PATTERNS[preset]) return DASH_PATTERNS[preset];
  const custom = first(line, 'custDash');
  if (!custom) return null;
  const stops = children(custom, 'ds').slice(0, 8).flatMap(stop => {
    const length = Math.max(1, round(number(attr(stop, 'd'), 100000) / 1000));
    return attr(stop, 'sp') === '1' ? [length, 1] : [length];
  });
  return stops.length ? stops : null;
}

const dashArray = (pattern, scale) => pattern.map(length => round(Math.max(0.05, length * scale))).join(' ');

// ---------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------

const PRESET_COLORS = {
  aliceblue: 'f0f8ff', aqua: '00ffff', black: '000000', blue: '0000ff', brown: 'a52a2a', coral: 'ff7f50',
  cyan: '00ffff', darkblue: '00008b', darkcyan: '008b8b', darkgray: 'a9a9a9', darkgrey: 'a9a9a9',
  darkgreen: '006400', darkorange: 'ff8c00', darkred: '8b0000', dimgray: '696969', dimgrey: '696969',
  fuchsia: 'ff00ff', gold: 'ffd700', gray: '808080', grey: '808080', green: '008000', indigo: '4b0082',
  ivory: 'fffff0', khaki: 'f0e68c', lavender: 'e6e6fa', lightblue: 'add8e6', lightgray: 'd3d3d3',
  lightgrey: 'd3d3d3', lightgreen: '90ee90', lightyellow: 'ffffe0', lime: '00ff00', magenta: 'ff00ff',
  maroon: '800000', navy: '000080', olive: '808000', orange: 'ffa500', orchid: 'da70d6', pink: 'ffc0cb',
  plum: 'dda0dd', purple: '800080', red: 'ff0000', salmon: 'fa8072', silver: 'c0c0c0', skyblue: '87ceeb',
  tan: 'd2b48c', teal: '008080', tomato: 'ff6347', turquoise: '40e0d0', violet: 'ee82ee', wheat: 'f5deb3',
  white: 'ffffff', yellow: 'ffff00', yellowgreen: '9acd32',
};

function rgbFromHex(value) {
  const hex = String(value || '').replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(hex)) return null;
  return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16), a: 1 };
}

function hexFromRgb(rgb) {
  const part = value => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');
  return '#' + part(rgb.r) + part(rgb.g) + part(rgb.b);
}

function cssColor(rgb) {
  if (!rgb) return '';
  if (rgb.a >= 1) return hexFromRgb(rgb);
  return `rgba(${Math.round(rgb.r)},${Math.round(rgb.g)},${Math.round(rgb.b)},${round(rgb.a)})`;
}

function rgbToHsl({ r, g, b }) {
  const red = r / 255, green = g / 255, blue = b / 255;
  const max = Math.max(red, green, blue), min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: lightness };
  const delta = max - min;
  const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  const hue = max === red ? ((green - blue) / delta + (green < blue ? 6 : 0)) : max === green ? (blue - red) / delta + 2 : (red - green) / delta + 4;
  return { h: hue / 6, s: saturation, l: lightness };
}

function hslToRgb({ h, s, l }) {
  const hue = (h % 1 + 1) % 1;
  if (s === 0) return { r: l * 255, g: l * 255, b: l * 255, a: 1 };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = offset => {
    let value = hue + offset;
    if (value < 0) value += 1;
    if (value > 1) value -= 1;
    if (value < 1 / 6) return p + (q - p) * 6 * value;
    if (value < 1 / 2) return q;
    if (value < 2 / 3) return p + (q - p) * (2 / 3 - value) * 6;
    return p;
  };
  return { r: channel(1 / 3) * 255, g: channel(0) * 255, b: channel(-1 / 3) * 255, a: 1 };
}

function applyTransforms(rgb, node) {
  if (!rgb || !node) return rgb;
  let result = { ...rgb };
  let lumMod = 1, lumOff = 0, shade = 1, tint = 0;
  for (const transform of children(node)) {
    const value = number(attr(transform, 'val'), null);
    if (value === null) continue;
    if (transform.localName === 'lumMod') lumMod *= value / 100000;
    else if (transform.localName === 'lumOff') lumOff += value / 100000;
    else if (transform.localName === 'shade') shade *= value / 100000;
    else if (transform.localName === 'tint') tint = Math.max(tint, value / 100000);
    else if (transform.localName === 'alpha') result.a = value / 100000;
  }
  if (lumMod !== 1 || lumOff !== 0) {
    const hsl = rgbToHsl(result);
    result = hslToRgb({ ...hsl, l: Math.max(0, Math.min(1, hsl.l * lumMod + lumOff)) });
  }
  if (shade !== 1) result = { ...result, r: result.r * shade, g: result.g * shade, b: result.b * shade };
  if (tint) result = { ...result, r: result.r + (255 - result.r) * tint, g: result.g + (255 - result.g) * tint, b: result.b + (255 - result.b) * tint };
  return result;
}

function basicColor(node) {
  if (!node) return null;
  if (node.localName === 'srgbClr') return rgbFromHex(attr(node, 'val'));
  if (node.localName === 'sysClr') return rgbFromHex(attr(node, 'lastClr') || (attr(node, 'val') === 'window' ? 'ffffff' : '000000'));
  if (node.localName === 'prstClr') return rgbFromHex(PRESET_COLORS[String(attr(node, 'val')).toLowerCase()]);
  return null;
}

function colorElement(node, ctx) {
  if (!node) return null;
  if (node.localName === 'schemeClr') {
    let role = attr(node, 'val') || 'tx1';
    if (role === 'phClr') role = ctx.phColor || 'tx1';
    const slot = ctx.theme.clrMap[role] || role;
    const rgb = rgbFromHex(ctx.theme.scheme[slot] || ctx.theme.scheme[role] || '');
    return applyTransforms(rgb || rgbFromHex('000000'), node);
  }
  const rgb = basicColor(node);
  return rgb ? applyTransforms(rgb, node) : null;
}

const colorOf = (fillNode, ctx) => fillNode ? colorElement(children(fillNode)[0], ctx) : null;

// A style reference (fillRef/lnRef/bgRef) carries the placeholder colour that
// its referenced theme entry resolves as phClr.
function withPhColor(ctx, reference, render) {
  const element = children(reference)[0];
  const previous = ctx.phColor;
  if (element && element.localName === 'schemeClr') ctx.phColor = attr(element, 'val') || previous;
  try { return render(); } finally { ctx.phColor = previous; }
}

function gradientValue(node, ctx) {
  if (!node) return '';
  const stops = [];
  for (const stop of descendants(node, 'gs').slice(0, 12)) {
    const color = colorElement(children(stop)[0], ctx);
    if (!color) continue;
    const position = Math.max(0, Math.min(100, number(attr(stop, 'pos'), 0) / 1000));
    stops.push(`${cssColor(color)} ${round(position)}%`);
  }
  if (stops.length < 2) return '';
  const angle = number(attr(first(node, 'lin'), 'ang'), 0) / 60000 + 90;
  return `linear-gradient(${round(angle)}deg,${stops.join(',')})`;
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

function rectOf(transform) {
  if (!transform) return null;
  const offset = child(transform, 'off'), extent = child(transform, 'ext');
  if (!offset || !extent) return null;
  return {
    x: number(attr(offset, 'x')), y: number(attr(offset, 'y')),
    w: number(attr(extent, 'cx')), h: number(attr(extent, 'cy')),
    rot: number(attr(transform, 'rot')) / 60000,
    flipH: flag(attr(transform, 'flipH')), flipV: flag(attr(transform, 'flipV')),
  };
}

function groupRect(transform) {
  const rect = rectOf(transform);
  if (!rect) return null;
  const inner = child(transform, 'chOff'), extent = child(transform, 'chExt');
  return {
    ...rect,
    childX: number(attr(inner, 'x')), childY: number(attr(inner, 'y')),
    childW: Math.max(1, number(attr(extent, 'cx'), rect.w)), childH: Math.max(1, number(attr(extent, 'cy'), rect.h)),
  };
}

const percent = (value, origin, span) => round((value - origin) / span * 100) + '%';

function positionStyle(rect, frame) {
  if (!rect) return '';
  const styles = ['position:absolute',
    `left:${percent(rect.x, frame.x, frame.w)}`,
    `top:${percent(rect.y, frame.y, frame.h)}`,
    `width:${round(rect.w / frame.w * 100)}%`,
    `height:${round(rect.h / frame.h * 100)}%`];
  const transform = [];
  if (rect.rot) transform.push(`rotate(${round(rect.rot)}deg)`);
  if (rect.flipH) transform.push('scaleX(-1)');
  if (rect.flipV) transform.push('scaleY(-1)');
  if (transform.length) styles.push(`transform:${transform.join(' ')}`);
  return styles.join(';');
}

function roundRectRadius(geometry, rect) {
  if (!rect) return 0;
  const adjustment = child(child(geometry, 'avLst'), 'gd');
  const raw = attr(adjustment, 'fmla').replace(/^val\s+/, '');
  const value = /^\d+(?:\.\d+)?$/.test(raw) ? number(raw) / 100000 : 0.16667;
  return Math.max(0, Math.min(0.5, value)) * Math.min(rect.w, rect.h);
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

const CLR_MAP_KEYS = ['bg1', 'tx1', 'bg2', 'tx2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];

async function loadTheme(reader, masterTarget, master) {
  const theme = { clrMap: {}, scheme: {}, majorFont: '', minorFont: '', fonts: { major: {}, minor: {} }, fills: [], backgroundFills: [], lines: [] };
  if (!masterTarget) return theme;
  const clrMap = child(master, 'clrMap');
  for (const key of CLR_MAP_KEYS) if (clrMap && has(clrMap, key)) theme.clrMap[key] = attr(clrMap, key);
  const masterRelations = await reader.relationships(masterTarget, true);
  const themeTarget = [...masterRelations.values()].find(value => /theme\/[^/]+\.xml$/.test(value));
  if (!themeTarget) return theme;
  const document = rootOf(await reader.xml(themeTarget, true));
  const scheme = first(document, 'clrScheme');
  for (const entry of children(scheme)) {
    const rgb = basicColor(children(entry)[0]);
    if (rgb) theme.scheme[entry.localName] = hexFromRgb(rgb);
  }
  const fonts = first(document, 'fontScheme');
  for (const bucket of ['major', 'minor']) {
    const node = first(fonts, bucket + 'Font');
    if (!node) continue;
    for (const script of ['latin', 'ea', 'cs']) theme.fonts[bucket][script] = attr(first(node, script), 'typeface');
    for (const font of children(node, 'font')) {
      const script = attr(font, 'script');
      if (['Hans', 'Hant', 'Jpan', 'Hang'].includes(script)) theme.fonts[bucket][script] = attr(font, 'typeface');
    }
  }
  const format = first(document, 'fmtScheme');
  theme.fills = children(first(format, 'fillStyleLst'));
  theme.backgroundFills = children(first(format, 'bgFillStyleLst'));
  theme.effects = children(first(format, 'effectStyleLst'), 'effectStyle');
  theme.lines = children(first(format, 'lnStyleLst'));
  return theme;
}

function fontFamily(typeface, ctx, language) {
  if (!typeface) return '';
  const alias = /^\+(mj|mn)-(lt|ea|cs)$/.exec(typeface);
  if (alias) {
    const fonts = ctx.theme.fonts[alias[1] === 'mj' ? 'major' : 'minor'];
    if (alias[2] === 'lt') return fonts.latin;
    if (alias[2] === 'cs') return fonts.cs;
    const script = /^ja/i.test(language) ? 'Jpan' : /^ko/i.test(language) ? 'Hang'
      : /^zh-(TW|HK|MO|Hant)/i.test(language) ? 'Hant' : 'Hans';
    return fonts.ea || fonts[script] || '';
  }
  return typeface;
}

function fontStack(fonts = {}) {
  return [...new Set(['latin', 'ea', 'cs']
    .map(script => String(fonts[script] || '').replace(/["'\\,;&{}<>]/g, '').trim())
    .filter(Boolean))].join(',');
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

function mergeRunProperties(target, source, ctx) {
  if (!source) return target;
  if (has(source, 'sz')) target.size = number(attr(source, 'sz')) / 100;
  if (has(source, 'b')) target.bold = flag(attr(source, 'b'));
  if (has(source, 'i')) target.italic = flag(attr(source, 'i'));
  if (has(source, 'u')) target.underline = !['none', '0', 'false'].includes(String(attr(source, 'u')).toLowerCase());
  if (has(source, 'strike')) target.strike = !['noStrike', 'none', '0'].includes(attr(source, 'strike'));
  if (has(source, 'spc')) target.spacing = number(attr(source, 'spc')) / 100;
  if (has(source, 'baseline')) target.baseline = number(attr(source, 'baseline')) / 100000;
  if (has(source, 'lang')) target.language = attr(source, 'lang');
  const highlight = colorOf(child(source, 'highlight'), ctx);
  if (highlight) target.highlight = cssColor(highlight);
  const shadow = outerShadow(source, ctx);
  if (shadow) target.shadow = shadow;
  const color = colorOf(child(source, 'solidFill'), ctx);
  if (color) target.color = cssColor(color);
  const fonts = {};
  for (const script of ['latin', 'ea', 'cs']) {
    const font = attr(child(source, script), 'typeface');
    if (font) fonts[script] = font;
  }
  if (Object.keys(fonts).length) target.fonts = { ...target.fonts, ...fonts };
  return target;
}

function mergeParagraphProperties(target, source, ctx) {
  if (!source) return target;
  if (has(source, 'algn')) target.align = attr(source, 'algn');
  if (has(source, 'marL')) target.margin = number(attr(source, 'marL'));
  if (has(source, 'indent')) target.indent = number(attr(source, 'indent'));
  if (child(source, 'buFont')) target.bulletFont = attr(child(source, 'buFont'), 'typeface');
  if (child(source, 'buFontTx')) target.bulletFont = '';
  if (has(source, 'defTabSz')) target.tabSize = number(attr(source, 'defTabSz'));
  if (child(source, 'tabLst')) target.tabs = children(child(source, 'tabLst'), 'tab').slice(0, 32)
    .map(tab => ({ pos: number(attr(tab, 'pos')), align: attr(tab, 'algn') }));
  if (first(source, 'buNone')) target.bullet = null;
  else if (first(source, 'buChar')) target.bullet = attr(first(source, 'buChar'), 'char') || '•';
  else if (child(source, 'buAutoNum')) {
    const auto = child(source, 'buAutoNum');
    target.bullet = { type: attr(auto, 'type'), start: number(attr(auto, 'startAt'), null) };
  }
  // A local value replaces inherited spacing even across units or at zero.
  for (const [tag, key] of [['lnSpc', 'lineHeight'], ['spcBef', 'spaceBefore'], ['spcAft', 'spaceAfter']]) {
    const spacing = child(source, tag);
    if (!spacing) continue;
    const percent = number(attr(child(spacing, 'spcPct'), 'val'), null);
    const points = number(attr(child(spacing, 'spcPts'), 'val'), null);
    if (percent !== null) target[key] = { ratio: percent / 100000 };
    else if (points !== null) target[key] = { points: points / 100 };
  }
  if (has(source, 'lvl')) target.level = number(attr(source, 'lvl'), 0);
  return mergeRunProperties(target, child(source, 'defRPr'), ctx);
}

// Placeholder text styles cascade master -> layout -> shape -> paragraph -> run.
function textDefaults(ctx, shape, level) {
  const levelName = 'lvl' + (level + 1) + 'pPr';
  const defaults = { size: null, bold: false, italic: false, underline: false, color: '', fonts: {}, align: '', bullet: undefined, margin: null, indent: null, level };
  const placeholder = first(shape, 'ph');
  const bucket = /^(title|ctrTitle)$/.test(attr(placeholder, 'type') || '') ? 'titleStyle' : /^(body|subTitle|obj)$/.test(attr(placeholder, 'type') || '') ? 'bodyStyle' : 'otherStyle';
  mergeParagraphProperties(defaults, child(ctx.defaultText, 'defPPr'), ctx);
  mergeParagraphProperties(defaults, child(ctx.defaultText, levelName), ctx);
  const masterStyles = first(ctx.masterSheet, bucket);
  mergeParagraphProperties(defaults, child(masterStyles, levelName), ctx);
  const ref = child(child(shape, 'style'), 'fontRef');
  const family = attr(ref, 'idx');
  if (family === 'major' || family === 'minor') {
    const prefix = family === 'major' ? '+mj-' : '+mn-';
    defaults.fonts = { latin: prefix + 'lt', ea: prefix + 'ea', cs: prefix + 'cs' };
  }
  const ink = colorOf(ref, ctx);
  if (ink) defaults.color = cssColor(ink);
  if (ctx.tableText) Object.assign(defaults, ctx.tableText);
  const layoutShape = ctx.placeholder(ctx.layout, placeholder);
  if (layoutShape) mergeParagraphProperties(defaults, child(first(first(layoutShape, 'txBody'), 'lstStyle'), levelName), ctx);
  mergeParagraphProperties(defaults, child(first(first(shape, 'txBody'), 'lstStyle'), levelName), ctx);
  return defaults;
}

function bulletText(bullet, level, counters) {
  counters.length = level + 1;
  if (!bullet || typeof bullet === 'string') {
    counters[level] = null;
    return bullet ? bullet + ' ' : '';
  }
  const { type, start } = bullet;
  const previous = counters[level];
  // A changed startAt restarts numbering. Repeated list styles continue.
  const seed = Math.max(1, Math.min(32767, Math.trunc(start ?? 1)));
  const n = previous?.type === type && previous.seed === seed ? previous.n + 1 : seed;
  counters[level] = { type, seed, n };
  let label = String(n);
  if (/^alpha/.test(type)) {
    label = String.fromCharCode(65 + (n - 1) % 26).repeat(Math.min(8, Math.ceil(n / 26)));
  } else if (/^roman/.test(type) && n <= 3999) {
    let left = n;
    label = '';
    for (const [value, token] of [[1000,'M'],[900,'CM'],[500,'D'],[400,'CD'],[100,'C'],[90,'XC'],
      [50,'L'],[40,'XL'],[10,'X'],[9,'IX'],[5,'V'],[4,'IV'],[1,'I']]) {
      while (left >= value) { label += token; left -= value; }
    }
  }
  if (type.includes('Lc')) label = label.toLowerCase();
  if (type.endsWith('ParenBoth')) return '(' + label + ') ';
  return label + (type.endsWith('ParenR') ? ') ' : type.endsWith('Plain') ? ' ' : '. ');
}

function alignment(value, fallback) {
  return { l: 'left', ctr: 'center', r: 'right', just: 'justify', dist: 'justify', thaiDist: 'justify' }[value || fallback] || 'left';
}

function inlineRunStyles(run, ctx) {
  const styles = [];
  if (run.bold) styles.push('font-weight:700');
  if (run.italic) styles.push('font-style:italic');
  const decorations = [run.underline && 'underline', run.strike && 'line-through'].filter(Boolean);
  if (decorations.length) styles.push('text-decoration:' + decorations.join(' '));
  if (run.size > 0) styles.push(`font-size:${round(Math.min(run.size, 400) * (run.baseline ? 0.65 : 1) * ctx.autofit * 100 / ctx.widthPoints)}cqw`);
  if (run.color) styles.push(`color:${run.color}`);
  if (run.highlight) styles.push('background-color:' + run.highlight);
  if (run.shadow) styles.push('text-shadow:' + run.shadow);
  if (run.baseline) {
    styles.push('vertical-align:' + round(run.baseline / 0.65) + 'em', 'line-height:0');
    if (!run.size) styles.push('font-size:65%');
  }
  const fonts = fontStack(Object.fromEntries(Object.entries(run.fonts || {}).map(([key, value]) =>
    [key, fontFamily(value, ctx, run.language)])));
  if (fonts) styles.push(`font-family:${fonts},Arial,sans-serif`);
  if (run.spacing) styles.push(`letter-spacing:${round(run.spacing * 100 / ctx.widthPoints)}cqw`);
  return styles;
}

// Office datetime1..13 are live fields. Keep the stored text for fixed dates
// and unknown field formats. Use one timestamp for the whole presentation.
function dateField(type, language, now) {
  const match = /^datetime(1[0-3]|[1-9])$/i.exec(type);
  if (!match) return null;
  const id = Number(match[1]);
  const options = {};
  if (id <= 9) {
    if (id !== 6 && id !== 7) options.day = 'numeric';
    options.month = [1,8,9].includes(id) ? 'numeric' : [5,7].includes(id) ? 'short' : 'long';
    options.year = 'numeric';
    if (id === 2) options.weekday = 'long';
  }
  if (id >= 8) {
    options.hour = 'numeric';
    options.minute = '2-digit';
    if ([9,11,13].includes(id)) options.second = '2-digit';
    options.hour12 = id >= 12;
  }
  try { return now.toLocaleString(language || undefined, options); }
  catch { return null; }
}

function inlineRunHtml(node, ctx, defaults) {
  const run = mergeRunProperties({ ...defaults }, child(node, 'rPr'), ctx);
  let content = '';
  for (const text of children(node)) {
    if (text.localName === 't') content += escape(text.textContent);
    else if (text.localName === 'tab') content += '&#9;';
    else if (text.localName === 'br') content += '<br>';
  }
  if (node.localName === 'fld') {
    const type = attr(node, 'type');
    if (type === 'slidenum') content = String(ctx.slideNumber);
    else if (type.startsWith('datetime')) content = escape(dateField(type, run.language, ctx.now)) || content;
    else content = content.replace(/[‹«]?#[›»]?/g, '');
  }
  // Preserve explicit fonts and locale-specific aliases. An English theme run
  // with Han characters otherwise inherits the generic Hans serif mapping.
  if (/\p{Script=Han}/u.test(content) && !/^(zh|ja|ko)/i.test(run.language || '')
      && (!run.fonts.ea || /^\+m[jn]-ea$/.test(run.fonts.ea))) {
    run.fonts = { ...run.fonts, ea: 'Microsoft YaHei' };
  }
  return `<span style="${inlineRunStyles(run, ctx).join(';')}">${content}</span>`;
}

function mathHtml(node, ctx, defaults) {
  const properties = descendants(node, 'rPr').find(item => item.prefix === 'a'
    || /drawingml\/2006\/main/.test(item.namespaceURI || ''));
  const run = mergeRunProperties({ ...defaults }, properties, ctx);
  const html = renderOmml(node);
  if (!html) return '';
  return `<span class="office-math" style="${inlineRunStyles(run, ctx).join(';')}">${html}</span>`;
}

function paragraphHtml(node, ctx, defaults, index, widthEmu) {
  const properties = child(node, 'pPr');
  const merged = mergeParagraphProperties({ ...defaults }, properties, ctx);
  const level = has(properties, 'lvl') ? number(attr(properties, 'lvl'), 0) : (defaults.level || 0);
  const levelDefaults = level === defaults.level ? merged : mergeParagraphProperties(textDefaults(ctx, ctx.shape, level), properties, ctx);
  const styles = [`text-align:${alignment(levelDefaults.align)}`];
  if (ctx.noWrap) styles.push('white-space:pre', 'overflow-wrap:normal');
  else if (!levelDefaults.lineHeight && ctx.paragraphCount > 1 && /[\u3400-\u9fff]/.test(node.textContent)) styles.push('line-height:1.16');
  if (levelDefaults.margin !== null && levelDefaults.margin !== undefined) styles.push(`margin-left:${round(levelDefaults.margin / widthEmu * 100)}cqw`);
  if (levelDefaults.indent) styles.push(`text-indent:${round(levelDefaults.indent / widthEmu * 100)}cqw`);
  // The paragraph's own line box otherwise has a 15px minimum from the page,
  // even when every run has been scaled down for a narrow preview.
  const firstRun = child(node, 'r') || child(node, 'fld');
  const size = number(attr(child(firstRun, 'rPr'), 'sz')) / 100
    || levelDefaults.size || number(attr(child(node, 'endParaRPr'), 'sz')) / 100 || 18;
  const scaled = points => round(points * ctx.autofit * 100 / ctx.widthPoints) + 'cqw';
  styles.push('font-size:' + scaled(Math.min(size, 400)));
  for (const [property, spacing] of [['line-height', levelDefaults.lineHeight],
    ['margin-top', levelDefaults.spaceBefore], ['margin-bottom', levelDefaults.spaceAfter]]) {
    if (!ctx.outerSpacing && ((property === 'margin-top' && index === 0)
      || (property === 'margin-bottom' && index === ctx.paragraphCount - 1))) continue;
    if (property === 'line-height' && ctx.reduction && spacing?.points === undefined) {
      styles.push('line-height:' + round((spacing?.ratio ?? 1.25) * (1 - ctx.reduction)));
      continue;
    }
    if (!spacing) continue;
    const value = spacing.points !== undefined ? scaled(spacing.points)
      : spacing.ratio + (property === 'line-height' ? '' : 'em');
    styles.push(property + ':' + value);
  }

  styles.push('tab-size:' + round((levelDefaults.tabSize || 914400) / widthEmu * 100) + 'cqw');
  const parts = [];
  for (const item of children(node)) {
    if (item.localName === 'br') { parts.push('<br>'); continue; }
    if (item.localName === 'tab') { parts.push('&#9;'); continue; }
    if (item.localName === 'r' || item.localName === 'fld') {
      parts.push(inlineRunHtml(item, ctx, levelDefaults));
      continue;
    }
    if (['AlternateContent', 'm', 'oMath', 'oMathPara'].includes(item.localName)) {
      const mathNode = ['oMath', 'oMathPara'].includes(item.localName)
        ? item : first(item, 'oMath') || first(item, 'oMathPara');
      const formula = mathNode && mathHtml(mathNode, ctx, levelDefaults);
      if (formula) { parts.push(formula); continue; }
      const fallback = child(item, 'Fallback');
      for (const run of children(fallback)) {
        if (run.localName === 'r' || run.localName === 'fld') parts.push(inlineRunHtml(run, ctx, levelDefaults));
      }
      continue;
    }
    if (item.localName === 'endParaRPr') continue;
  }
  const bullet = levelDefaults.bullet === undefined ? null : levelDefaults.bullet;
  const prefix = parts.length ? bulletText(bullet, Math.min(8, Math.max(0, Math.trunc(level))), ctx.counters) : '';
  let marker = escape(typeof bullet === 'object' && !levelDefaults.indent ? prefix.trimEnd() : prefix);
  const font = fontStack({ latin: levelDefaults.bulletFont });
  if (font && typeof bullet === 'string') {
    const symbol = /^(Wingdings|Symbol|Webdings)/i.test(font) && bullet.charCodeAt(0) < 256
      ? String.fromCharCode(0xf000 + bullet.charCodeAt(0)) : bullet;
    marker = '<span style="font-family:' + font + '">' + escape(symbol) + '</span> ';
  }
  let content = parts.join('') || '<br>';
  const tabs = levelDefaults.tabs;
  if (tabs?.length && /[\t]|&#9;/.test(content) && !content.includes('<br>')) {
    // Split runs at tab boundaries, preserving the run's formatting on both sides.
    const cells = [''];
    for (const part of parts) {
      const run = /^(<span style="[^"]*">)([^<]*)<\/span>$/.exec(part);
      const pieces = run || part === '&#9;' ? (run?.[2] ?? part).split(/\t|&#9;/) : [part];
      pieces.forEach((piece, i) => {
        if (i) cells.push('');
        if (piece) cells[cells.length-1] += run ? run[1] + piece + '</span>' : piece;
      });
    }
    if (cells.length === tabs.length + 1) {
      styles.push('display:grid', 'grid-template-columns:' + tabs.map((t,i) =>
        round(Math.max(0,t.pos - (tabs[i-1]?.pos ?? levelDefaults.margin ?? 0)) / widthEmu * 100) + 'cqw').join(' ') + ' 1fr');
      cells[0] = marker + cells[0];
      marker = '';
      content = cells.map((v,i) => {
        const shift = { ctr: -50, r: -100, dec: -100 }[tabs[i-1]?.align] || 0;
        return '<span style="width:max-content;transform:translateX(' + shift + '%)">' + v + '</span>';
      }).join('');
    }
  }
  return '<p style="' + styles.join(';') + '">' + marker + content + '</p>';
}

function shapeText(shape, ctx, inherited) {
  // Text belongs to the shape itself; layout/master placeholders only supply
  // geometry and defaults. Their prompt strings ("Click to edit…") never show.
  const body = first(shape, 'txBody');
  if (!body) return '';
  const paragraphs = children(body, 'p').slice(0, MAX_PARAGRAPHS_PER_SHAPE);
  if (shape.localName !== 'tc' && !paragraphs.some(paragraph => descendants(paragraph, 't').some(text => text.textContent.trim()) || first(paragraph, 'fld'))) return '';
  const placeholder = first(shape, 'ph');
  const sources = [shape, inherited, ctx.placeholder(ctx.master, placeholder)]
    .map(item => child(child(item, 'txBody'), 'bodyPr')).filter(Boolean);
  const value = key => attr(sources.find(item => has(item, key)), key);
  const fit = sources.flatMap(item => children(item)).find(item =>
    ['normAutofit', 'noAutofit', 'spAutoFit'].includes(item.localName));
  const autofit = fit?.localName === 'normAutofit' ? fit : null;
  // Keep text metrics local to this body, including when a table follows it.
  const local = {
    ...ctx, shape, counters: [], paragraphCount: paragraphs.length, noWrap: value('wrap') === 'none',
    outerSpacing: flag(value('spcFirstLastPara')),
    autofit: Math.max(0.1, Math.min(1, number(attr(autofit, 'fontScale'), 100000) / 100000)),
    reduction: Math.min(0.2, Math.max(0, number(attr(autofit, 'lnSpcReduction')) / 100000)),
  };
  const html = paragraphs.map((paragraph, index) => paragraphHtml(paragraph, local,
    textDefaults(local, shape, number(attr(child(paragraph, 'pPr'), 'lvl'), 0)), index, ctx.widthEmu)).join('');
  const angle = round(number(value('rot')) / 60000);
  const anchor = { t: 'flex-start', ctr: 'center', b: 'flex-end' }[value('anchor')] || 'flex-start';
  const direction = value('vert');
  const writing = ['vert', 'eaVert', 'mongolianVert', 'wordArtVert', 'wordArtVertRtl'].includes(direction)
    ? 'writing-mode:vertical-rl;' + (direction === 'vert' ? 'text-orientation:sideways;' : 'text-orientation:upright;')
    : direction === 'vert270' ? 'writing-mode:sideways-lr;' : '';
  const padding = ['lIns', 'tIns', 'rIns', 'bIns'].map((key, i) =>
    number(value(key), i % 2 ? 45720 : 91440));
  const css = `${writing}display:flex;flex-direction:column;justify-content:${anchor};padding:${round(padding[1] / ctx.widthEmu * 100)}cqw ${round(padding[2] / ctx.widthEmu * 100)}cqw ${round(padding[3] / ctx.widthEmu * 100)}cqw ${round(padding[0] / ctx.widthEmu * 100)}cqw;`;
  if (angle) return { html: '<div style="position:absolute;inset:0;transform:rotate(' + angle + 'deg);' + css + '">' + html + '</div>', css: '' };
  return { html, css, grow: fit?.localName === 'spAutoFit' && !writing };
}

// ---------------------------------------------------------------------------
// Fills, lines and pictures
// ---------------------------------------------------------------------------

function shapeShadow(owner, properties, ctx, filter = false) {
  if (child(properties, 'effectLst') || child(properties, 'effectDag')) return outerShadow(properties, ctx, filter);
  const ref = child(child(owner, 'style'), 'effectRef');
  const effect = ctx.theme.effects?.[number(attr(ref, 'idx')) - 1];
  return effect ? withPhColor(ctx, ref, () => outerShadow(effect, ctx, filter)) : '';
}

function outerShadow(properties, ctx, filter = false) {
  const shadow = child(child(properties, 'effectLst'), 'outerShdw');
  const color = colorOf(shadow, ctx);
  if (!color) return '';
  const radians = number(attr(shadow, 'dir')) * Math.PI / 10800000;
  const distance = number(attr(shadow, 'dist'));
  const lengths = [Math.cos(radians) * distance, Math.sin(radians) * distance,
    Math.max(0, number(attr(shadow, 'blurRad'))) / (filter ? 2 : 1)];
  return lengths.map(n => round(n * 100 / ctx.widthEmu) + 'cqw').join(' ') + ' ' + cssColor(color);
}

function fillValue(properties, owner, ctx) {
  if (properties) {
    // Only a direct spPr child counts; a noFill inside <a:ln> describes the
    // outline, not the shape fill.
    if (child(properties, 'noFill')) return { background: 'transparent' };
    const solid = colorOf(child(properties, 'solidFill'), ctx);
    if (solid) return { background: cssColor(solid) };
    const gradient = gradientValue(child(properties, 'gradFill'), ctx);
    if (gradient) return { background: gradient };
  }
  const reference = child(first(owner, 'style'), 'fillRef');
  if (!reference) return null;
  const index = number(attr(reference, 'idx'), 0);
  if (index === 0) return { background: 'transparent' };
  return withPhColor(ctx, reference, () => {
    const entry = index >= 1001 ? ctx.theme.backgroundFills[index - 1001] : ctx.theme.fills[index - 1];
    if (entry) {
      if (first(entry, 'noFill')) return { background: 'transparent' };
      const solid = colorOf(first(entry, 'solidFill'), ctx);
      if (solid) return { background: cssColor(solid) };
      const gradient = gradientValue(first(entry, 'gradFill'), ctx);
      if (gradient) return { background: gradient };
    }
    const fallback = colorElement(children(reference)[0], ctx);
    return fallback ? { background: cssColor(fallback) } : null;
  });
}

function lineValue(properties, owner, ctx) {
  const line = child(properties, 'ln');
  if (line && child(line, 'noFill')) return null;
  const color = colorOf(child(line, 'solidFill'), ctx);
  let width = number(attr(line, 'w'), 0);
  const dash = dashValue(line);
  if (!color) {
    const reference = child(first(owner, 'style'), 'lnRef');
    const index = number(attr(reference, 'idx'), 0);
    return withPhColor(ctx, reference, () => {
      const entry = index ? ctx.theme.lines[index - 1] : null;
      if (entry && first(entry, 'noFill')) return null;
      const styleColor = colorOf(first(entry, 'solidFill'), ctx) || colorElement(children(reference)[0], ctx);
      if (!styleColor) return null;
      return { color: cssColor(styleColor), emu: width || number(attr(entry, 'w'), 12700), dash: dash || dashValue(entry) };
    });
  }
  return { color: cssColor(color), emu: width || 12700, dash };
}

async function pictureSource(blipFill, ctx) {
  if (!blipFill) return { source: '', target: '' };
  const candidates = [];
  const svg = first(blipFill, 'svgBlip');
  if (svg) candidates.push(attr(svg, 'r:embed') || attr(svg, 'embed'));
  const blip = first(blipFill, 'blip');
  if (blip) candidates.push(attr(blip, 'r:embed') || attr(blip, 'embed'));
  for (const id of candidates.filter(Boolean)) {
    const target = ctx.relations.get(id);
    if (!target) continue;
    const source = await ctx.image(target);
    if (source) return { source, target };
  }
  const target = candidates.filter(Boolean).map(id => ctx.relations.get(id)).find(Boolean);
  return target ? { source: '', target } : { source: '', target: '' };
}

function cropStyles(srcRect) {
  if (!srcRect) return '';
  const left = number(attr(srcRect, 'l')) / 100000, top = number(attr(srcRect, 't')) / 100000;
  const right = number(attr(srcRect, 'r')) / 100000, bottom = number(attr(srcRect, 'b')) / 100000;
  if (!left && !top && !right && !bottom) return '';
  const scaleX = 1 / Math.max(0.01, 1 - left - right), scaleY = 1 / Math.max(0.01, 1 - top - bottom);
  return `width:${round(scaleX * 100)}%;height:${round(scaleY * 100)}%;left:${round(-left * scaleX * 100)}%;top:${round(-top * scaleY * 100)}%;position:absolute;`;
}

function decorate(styles, node, properties, stroke, ctx) {
  const shadow = shapeShadow(node, properties, ctx);
  if (shadow) styles.push('box-shadow:' + shadow);
  if (stroke) {
    const width = stroke.emu / ctx.widthEmu * 100;
    styles.push('outline:' + round(width) + 'cqw ' + (stroke.dash ? 'dashed ' : 'solid ') + stroke.color,
      'outline-offset:' + round(-width / 2) + 'cqw');
  }
}

function pictureImage(source, blipFill) {
  const crop = cropStyles(child(blipFill, 'srcRect'));
  const opacity = children(child(blipFill, 'blip'), 'alphaModFix')
    .reduce((a, mod) => a * Math.min(1, Math.max(0, number(attr(mod, 'amt'), 100000) / 100000)), 1);
  const fit = crop || child(blipFill, 'stretch') ? 'fill' : 'contain';
  const style = crop || 'width:100%;height:100%;';
  return `<img src="${source}" alt="" style="max-width:none;object-fit:${fit};opacity:${round(opacity)};${style}">`;
}

async function pictureHtml(node, ctx, frame) {
  const properties = first(node, 'spPr');
  const rect = rectOf(first(properties, 'xfrm'));
  const preset = child(properties, 'prstGeom');
  const geometry = attr(preset, 'prst');
  const blipFill = first(node, 'blipFill');
  const { source, target } = await pictureSource(blipFill, ctx);
  const styles = [positionStyle(rect, frame), 'overflow:hidden'];
  const mask = presetOutline(geometry, preset, rect);
  if (mask) styles.push('clip-path:polygon(' + polygonClip(mask) + ')');
  if (geometry === 'ellipse') styles.push('border-radius:50%');
  if (geometry === 'roundRect') styles.push('border-radius:' + round(roundRectRadius(preset, rect) / ctx.widthEmu * 100) + 'cqw');
  decorate(styles, node, properties, lineValue(properties, node, ctx), ctx);
  const box = styles.join(';');
  if (!source) {
    const label = target ? path.posix.basename(target) : 'image';
    return `<div class="picture missing" style="${box}"><span>${escape(label)}</span></div>`;
  }
  return `<div class="picture" style="${box}">${pictureImage(source, blipFill)}</div>`;
}

// ---------------------------------------------------------------------------
// Tables, charts and connectors
// ---------------------------------------------------------------------------

// Office's built-in Medium Style 2 family is referenced by ID only.
const mediumTableAccents = [
  '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}', '{21E4AEA4-8DFA-4A89-87EB-49C32662AFE0}',
  '{F5AB1C69-6EDB-4FF4-983F-18BD219EF322}', '{00A15C55-8517-42AA-B614-E9B94910E393}',
  '{7DF18680-E054-41AD-8BC1-D1AEF772440D}', '{93296810-A885-4BE3-A3E7-6D5BEEA58F35}',
];

function tableTheme(table, ctx, rowCount, colCount) {
  const props = child(table, 'tblPr');
  const id = (child(props, 'tableStyleId')?.textContent || attr(ctx.tableStyles, 'def')).trim().toUpperCase();
  const definition = child(props, 'tableStyle') || children(ctx.tableStyles, 'tblStyle')
    .find(item => attr(item, 'styleId').toUpperCase() === id);
  const accent = rgbFromHex(ctx.theme.scheme['accent' + (mediumTableAccents.indexOf(id) + 1)] || '');
  const enabled = key => flag(attr(props, key));
  return (r, c) => {
    const parts = ['wholeTbl'];
    const band = (i, header) => (i - Number(enabled(header))) % 2 === 0;
    if (enabled('bandRow')) parts.push(band(r, 'firstRow') ? 'band1H' : 'band2H');
    if (enabled('bandCol')) parts.push(band(c, 'firstCol') ? 'band1V' : 'band2V');
    if (enabled('firstCol') && !c) parts.push('firstCol');
    if (enabled('lastCol') && c === colCount - 1) parts.push('lastCol');
    if (enabled('lastRow') && r === rowCount - 1) parts.push('lastRow');
    if (enabled('firstRow') && !r) parts.push('firstRow');
    const result = { text: {}, borders: {} };
    if (!definition && accent) {
      const strong = parts.some(name => ['firstRow', 'firstCol', 'lastCol'].includes(name));
      const tint = parts.includes('band1H') || parts.includes('band1V') ? .4 : .2;
      // DrawingML tint mixes with white in linear RGB.
      const mix = n => {
        const linear = n <= 10 ? n / 3294.6 : ((n / 255 + .055) / 1.055) ** 2.4;
        return 255 * (1.055 * (1 - tint + tint * linear) ** (1 / 2.4) - .055);
      };
      result.fill = strong ? cssColor(accent) : hexFromRgb({ r: mix(accent.r), g: mix(accent.g), b: mix(accent.b) });
      result.text = { bold: strong || parts.includes('lastRow'), color: strong ? '#ffffff' : '#000000' };
      result.border = '0.1cqw solid #ffffff';
      if (parts.includes('firstRow')) result.header = true;
    }
    for (const name of parts) {
      const part = child(definition, name);
      if (!part) continue;
      const text = child(part, 'tcTxStyle'), cell = child(part, 'tcStyle');
      const ink = children(text).map(node => colorElement(node, ctx)).find(Boolean);
      if (ink) result.text.color = cssColor(ink);
      if (has(text, 'b') && attr(text, 'b') !== 'def') result.text.bold = flag(attr(text, 'b'));
      const fill = child(cell, 'fill');
      const bg = colorOf(child(fill, 'solidFill'), ctx);
      if (bg) result.fill = cssColor(bg);
      if (child(fill, 'noFill')) result.fill = 'transparent';
      for (const edge of children(child(cell, 'tcBdr'))) {
        const line = child(edge, 'ln');
        if (line) result.borders[edge.localName] = line;
      }
    }
    return result;
  };
}

function slideTableHtml(table, ctx, frame, rect) {
  const grid = children(first(table, 'tblGrid'), 'gridCol').slice(0, MAX_TABLE_COLUMNS);
  const total = grid.reduce((sum, column) => sum + number(attr(column, 'w')), 0) || 1;
  const columns = grid.map(column => `<col style="width:${round(number(attr(column, 'w')) / total * 100)}%">`).join('');
  const rows = [];
  const records = children(table, 'tr').slice(0, MAX_TABLE_ROWS);
  const themeAt = tableTheme(table, ctx, records.length, grid.length);
  for (const [r, row] of records.entries()) {
    const cells = [];
    for (const [c, cell] of children(row, 'tc').slice(0, MAX_TABLE_COLUMNS).entries()) {
      if (flag(attr(cell, 'hMerge')) || flag(attr(cell, 'vMerge'))) continue;
      const properties = first(cell, 'tcPr');
      const theme = themeAt(r, c);
      const styles = ['border:' + (theme.border || 'none')];
      if (theme.header) styles.push('border-bottom:0.3cqw solid #ffffff');
      const fill = colorOf(child(properties, 'solidFill'), ctx);
      if (fill) styles.push(`background:${cssColor(fill)}`);
      else if (theme.fill && !child(properties, 'noFill')) styles.push('background:' + theme.fill);
      const borders = [['lnL', 'left'], ['lnR', 'right'], ['lnT', 'top'], ['lnB', 'bottom']];
      for (const [name, side] of borders) {
        const inside = { left: c, right: grid.length - c - 1, top: r, bottom: records.length - r - 1 };
        const key = side === 'left' || side === 'right' ? 'insideV' : 'insideH';
        const line = child(properties, name) || (inside[side] ? theme.borders[key] : theme.borders[side]);
        if (child(line, 'noFill')) { styles.push('border-' + side + ':none'); continue; }
        if (!line) continue;
        const color = colorOf(child(line, 'solidFill'), ctx);
        if (!color) continue;
        const width = has(line, 'w') ? round(number(attr(line, 'w')) * 100 / ctx.widthEmu) + 'cqw' : '1px';
        styles.push('border-' + side + ':' + width + (dashValue(line) ? ' dashed ' : ' solid ') + cssColor(color));
      }
      const span = number(attr(cell, 'gridSpan'), 1), rowSpan = number(attr(cell, 'rowSpan'), 1);
      const anchor = { t: 'top', ctr: 'middle', b: 'bottom' }[attr(properties, 'anchor')] || 'top';
      styles.push(`vertical-align:${anchor}`);
      const padding = ['marL', 'marT', 'marR', 'marB'].map((key, i) => number(attr(properties, key), i % 2 ? 45720 : 91440));
      styles.push(`padding:${round(padding[1] / ctx.widthEmu * 100)}cqw ${round(padding[2] / ctx.widthEmu * 100)}cqw ${round(padding[3] / ctx.widthEmu * 100)}cqw ${round(padding[0] / ctx.widthEmu * 100)}cqw`);
      const textHtml = shapeText(cell, { ...ctx, tableText: theme.text })?.html || '';
      const spanAttribute = span > 1 ? ` colspan="${Math.min(span, MAX_TABLE_COLUMNS)}"` : '';
      const rowAttribute = rowSpan > 1 ? ` rowspan="${Math.min(rowSpan, MAX_TABLE_ROWS)}"` : '';
      cells.push(`<td${spanAttribute}${rowAttribute} style="${styles.join(';')}">${textHtml}</td>`);
    }
    rows.push(`<tr style="height:${round(number(attr(row, 'h'), 0) / Math.max(1, rect ? rect.h : 1) * 100)}%">${cells.join('')}</tr>`);
  }
  return `<table style="${positionStyle(rect, frame)};table-layout:fixed;border-collapse:collapse;background:transparent"><colgroup>${columns}</colgroup>${rows.join('')}</table>`;
}

async function chartHtml(node, ctx, frame, rect) {
  const chartId = attr(first(node, 'chart'), 'r:id');
  const target = chartId ? ctx.relations.get(chartId) : '';
  const document = target ? rootOf(await ctx.xml(target, true)) : null;
  if (!document) return '';
  const chart = child(document, 'chart') || document;
  const titleNode = child(chart, 'title');
  const title = descendants(titleNode, 't').map(item => item.textContent).join('').trim()
    || descendants(first(titleNode, 'strCache'), 'v').map(item => item.textContent).join('').trim();
  // Cache indices can skip missing values. Never shift later points to the left.
  let count = 0, limited = false;
  function points(container) {
    const data = new Map();
    const declared = Math.trunc(number(attr(first(container, 'ptCount'), 'val')));
    if (declared > 256) limited = true;
    count = Math.max(count, Math.min(256, declared));
    for (const [i, point] of descendants(container, 'pt').entries()) {
      const index = number(attr(point, 'idx'), i);
      if (!Number.isInteger(index) || index < 0 || index >= 256) { limited = true; continue; }
      data.set(index, child(point, 'v')?.textContent || '');
      count = Math.max(count, index + 1);
    }
    return data;
  }
  const categories = points(first(document, 'cat'));
  const plot = first(document, 'plotArea');
  const groups = children(plot).filter(n => n.localName.endsWith('Chart'));
  const group = groups[0], kind = group?.localName;
  const val = (n, key) => attr(child(n, key), 'val');
  const entries = descendants(plot, 'ser');
  if (entries.length > 32) limited = true;
  const series = [], datasets = [];
  const styleColor = props => cssColor(colorOf(child(props, 'solidFill'), ctx));
  const lineStyle = line => ({
    color: styleColor(line), hidden: !!child(line, 'noFill'),
    width: number(attr(line, 'w')) * 600 / (rect?.w || 1), dash: dashValue(line),
  });
  function readAxis(axis) {
    const scaling = child(axis, 'scaling'), title = child(axis, 'title');
    const grid = child(axis, 'majorGridlines');
    const minor = child(axis,'minorGridlines'), units = child(axis,'dispUnits');
    const unit = val(units,'builtInUnit');
    const divisor = number(val(units,'custUnit')) || ({
      hundreds:100, thousands:1e3, tenThousands:1e4, hundredThousands:1e5,
      millions:1e6, tenMillions:1e7, hundredMillions:1e8, billions:1e9, trillions:1e12,
    })[unit];
    return {
      hidden: flag(val(axis,'delete')), minor: minor && lineStyle(child(minor,'ln')),
      minorStep: number(val(axis,'minorUnit')), divisor: divisor > 0 ? divisor : 1,
      unitLabel: child(units,'dispUnitsLbl') && (descendants(units,'t').map(n=>n.textContent).join('') || unit.replace(/([A-Z])/g,' $1') || '×'+divisor),
      title: descendants(title, 't').map(t => t.textContent).join('') || first(title, 'v')?.textContent || '',
      grid: grid ? lineStyle(first(grid, 'ln')) : null,
      log: number(val(scaling, 'logBase')), reverse: val(scaling, 'orientation') === 'maxMin',
      crosses: val(axis, 'crosses'), crossesAt: number(val(axis, 'crossesAt'), null),
      tickPosition: val(axis, 'tickLblPos'), crossBetween: val(axis, 'crossBetween'),
      baseUnit: val(axis, 'baseTimeUnit'), timeUnit: val(axis, 'majorTimeUnit'),
      min: number(val(scaling, 'min'), null), max: number(val(scaling, 'max'), null),
      step: number(val(axis, 'majorUnit')), format: attr(child(axis, 'numFmt'), 'formatCode'),
    };
  }
  for (const entry of entries.slice(0, 32)) {
    const name = first(child(entry, 'tx'), 'v')?.textContent || 'Series';
    const xy = child(entry, 'xVal') || child(entry, 'yVal');
    const source = child(entry, xy ? 'yVal' : 'val');
    const x = xy ? points(child(entry, 'xVal')) : null;
    const values = points(source);
    if (val(first(document, 'chart'), 'dispBlanksAs') === 'zero') {
      for (let i = 0; i < count; i++) if (!values.get(i)?.trim()) values.set(i, '0');
    }
    if (xy) series.push({ name: name + ' X', values: x });
    series.push({ name: name + (xy ? ' Y' : ''), values });
    const props = child(entry, 'spPr'), line = child(props, 'ln');
    const labels = child(entry, 'dLbls') || child(group, 'dLbls');
    const labelSettings = n => {
      const opts = {};
      for (const key of ['showVal','showCatName','showSerName','showPercent','delete']) {
        if (child(n,key)) opts[key] = flag(val(n,key),true);
      }
      if (child(n,'separator')) opts.separator = child(n,'separator').textContent;
      if (child(n,'dLblPos')) opts.pos = val(n,'dLblPos');
      if (child(n,'numFmt')) opts.format = attr(child(n,'numFmt'),'formatCode');
      if (child(n,'tx')) opts.text = descendants(child(n,'tx'),'t').map(t=>t.textContent).join('') || first(child(n,'tx'),'v')?.textContent;
      return opts;
    };
    const layers = [child(group,'dLbls'),child(entry,'dLbls')];
    const overrides = new Map();
    for (const n of layers.flatMap(layer=>children(layer,'dLbl'))) {
      const i = number(val(n,'idx'));
      overrides.set(i,{...overrides.get(i),...labelSettings(n)});
    }
    const trends = children(entry,'trendline').slice(0,8).map(n=>({
      type: val(n,'trendlineType') || 'linear', order:number(val(n,'order'),2), period:number(val(n,'period'),2),
      intercept:number(val(n,'intercept'),null), forward:number(val(n,'forward')), backward:number(val(n,'backward')),
      equation:flag(val(n,'dispEq')), r2:flag(val(n,'dispRSqr')), style:lineStyle(first(child(n,'spPr'),'ln')),
    }));
    const colors = new Map();
    for (const point of children(entry, 'dPt')) {
      const color = styleColor(child(point, 'spPr'));
      if (color) colors.set(number(val(point, 'idx')), color);
    }
    const scatter = val(group, 'scatterStyle');
    const marker = val(child(entry, 'marker'), 'symbol');
    const smooth = child(entry, 'smooth') || child(group, 'smooth');
    const errors = children(entry, 'errBars').slice(0, 2).map(err => ({
      direction: val(err, 'errDir'), side: val(err, 'errBarType'), type: val(err, 'errValType'),
      amount: number(val(err, 'val'), 1), capped: !!child(err,'noEndCap') && !flag(val(err,'noEndCap'),true),
      plus: points(child(err, 'plus')), minus: points(child(err, 'minus')),
      style: lineStyle(child(child(err, 'spPr'), 'ln')),
    }));
    datasets.push({
      name, x, values, colors, index: datasets.length,
      trends, overrides, labelOptions:Object.assign({},...layers.map(labelSettings)),
      invert:flag(val(entry,'invertIfNegative'),true), inverseColor:styleColor(first(entry,'invertSolidFillFmt') && first(first(entry,'invertSolidFillFmt'),'spPr')),
      errors, stroke: lineStyle(line), symbol: marker,
      markerSize: number(val(child(entry, 'marker'), 'size')) * 600 * 12700 / (rect?.w || 1),
      markerColor: styleColor(child(child(entry, 'marker'), 'spPr')),
      sourceFormat: first(source, 'formatCode')?.textContent,
      color: styleColor(props) || styleColor(line) || styleColor(child(child(entry, 'marker'), 'spPr')),
      line: !child(line, 'noFill') && (kind !== 'scatterChart' || !['marker','none'].includes(scatter)),
      smooth: smooth ? flag(attr(smooth, 'val'), true) : ['smooth', 'smoothMarker'].includes(scatter),
      marker: marker ? marker !== 'none' : kind === 'scatterChart' ? !['line','smooth'].includes(scatter) : flag(val(group, 'marker'), true),
      format: attr(child(labels, 'numFmt'), 'formatCode') || first(source, 'formatCode')?.textContent,
      labels: flag(val(labels, 'showVal')), category: flag(val(labels, 'showCatName')), percent: flag(val(labels, 'showPercent')),
    });
  }
  if (!series.length) return '';
  const valueAxes = children(plot, 'valAx');
  if (kind === 'scatterChart' && ['l','r'].includes(val(valueAxes[0], 'axPos'))) valueAxes.reverse();
  const axes = valueAxes.map(readAxis);
  const dateAxis = child(plot, 'dateAx');
  const category = readAxis(dateAxis || child(plot, 'catAx'));
  category.date = !!dateAxis;
  category.format ||= first(first(group, 'cat'), 'formatCode')?.textContent;
  if (dateAxis && (!category.format || category.format === 'General')) category.format = 'yyyy-mm-dd';
  const palette = ['4f81bd','c0504d','9bbb59','8064a2','4bacc6','f79646'].map((hex, i) =>
    ctx.theme.scheme['accent' + (i+1)] || '#' + hex);
  const legend = first(document, 'legend');
  const supported = ['barChart','lineChart','scatterChart','pieChart','doughnutChart'].includes(kind)
    && groups.length === 1 && (!first(plot,'trendline') || ['lineChart','scatterChart','barChart'].includes(kind) && !/stacked/i.test(val(group,'grouping')))
    && !limited && datasets.length <= 12 && rect?.w && rect?.h;
  const svg = supported && chartSvg({
    kind, series: datasets, title, categories, count, palette, axes, aspect: rect.h / rect.w,
    category, date1904: flag(val(document, 'date1904')),
    font: 600 * 16 * 12700 / rect?.w,
    noTitle: flag(val(first(document, 'chart'), 'autoTitleDeleted'), kind === 'scatterChart'),
    overlay: flag(val(legend,'overlay'), kind === 'pieChart'),
    legend: legend && !flag(val(legend, 'delete')) ? val(legend, 'legendPos') || 'r' : '',
    span: val(first(document, 'chart'), 'dispBlanksAs') === 'span',
    grouping: val(group, 'grouping'), horizontal: val(group,'barDir') === 'bar',
    gap: Math.max(0, number(val(group, 'gapWidth'), 150)),
    vary: flag(val(group,'varyColors'), kind === 'barChart' && entries.length === 1),
    reverse: category.reverse,
    angle: number(val(group,'firstSliceAng')), hole: number(val(group,'holeSize'), 50),
  });
  if (limited) ctx.truncated = true;
  const cells = (data, tag) => Array.from({ length: count }, (_, i) =>
    '<' + tag + '>' + escape(data.get(i) || '') + '</' + tag + '>').join('');
  const header = categories.size ? '<tr><th></th>' + cells(categories, 'th') + '</tr>' : '';
  const body = series.map(entry => '<tr><th>' + escape(entry.name) + '</th>' + cells(entry.values, 'td') + '</tr>').join('');
  const table = '<table' + (svg ? ' hidden' : '') + '>' + header + body + '</table>';
  const fallback = '<strong>' + escape(title || 'Chart') + (limited ? ' (partial data)' : '') + '</strong>';
  const style = svg ? ';padding:0;border:none;background:transparent' : ';overflow:auto';
  return '<div class="chart" style="' + positionStyle(rect, frame) + style + '">' + (svg || fallback) + table + '</div>';
}

function connectorHtml(node, ctx, frame) {
  const properties = first(node, 'spPr');
  const rect = rectOf(first(properties, 'xfrm'));
  if (!rect) return '';
  const line = lineValue(properties, node, ctx);
  if (!line) return '';
  const x1 = rect.flipH ? 100 : 0, x2 = rect.flipH ? 0 : 100;
  const y1 = rect.flipV ? 100 : 0, y2 = rect.flipV ? 0 : 100;
  const lineProperties = child(properties, 'ln');
  const head = child(lineProperties, 'headEnd');
  const tail = child(lineProperties, 'tailEnd');
  const id = `line-${ctx.slideNumber}-${String(attr(first(node, 'cNvPr'), 'id') || ctx.count).replace(/[^\w-]/g, '')}`;
  // Use the viewport directly so short, wide connectors do not squash markers.
  function marker(name, end) {
    const type = attr(end, 'type');
    const path = new Map([
      ['triangle', 'M0 0 L10 5 L0 10 Z'], ['arrow', 'M1 1 L9 5 L1 9'],
      ['stealth', 'M0 0 L10 5 L0 10 L3 5 Z'], ['diamond', 'M0 5 L5 0 L10 5 L5 10 Z'],
      ['oval', 'M0 5 A5 5 0 1 1 10 5 A5 5 0 1 1 0 5 Z'],
    ]).get(type);
    if (!path) return '';
    const size = key => attr(end, key) === 'sm' ? 2 : attr(end, key) === 'lg' ? 5 : 3;
    const paint = type === 'arrow' ? 'fill="none" stroke="' + line.color + '" stroke-width="2"' : 'fill="' + line.color + '"';
    return `<marker id="${id}-${name}" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="${size('len')}" markerHeight="${size('w')}" preserveAspectRatio="none" orient="auto-start-reverse" markerUnits="strokeWidth"><path d="${path}" ${paint}/></marker>`;
  }
  const start = marker('head', head), end = marker('tail', tail);
  const defs = start || end ? '<defs>' + start + end + '</defs>' : '';
  const markerStart = start ? ` marker-start="url(#${id}-head)"` : '';
  const markerEnd = end ? ` marker-end="url(#${id}-tail)"` : '';
  const strokeWidth = Math.max(0.05, line.emu / ctx.widthEmu * 100);
  const dash = line.dash?.map(n => round(n * strokeWidth) + 'cqw').join(' ');
  const stroke = `stroke="${line.color}" stroke-width="${round(strokeWidth)}cqw"${dash ? ' stroke-dasharray="' + dash + '"' : ''}`;
  const styles = [`left:${percent(rect.x, frame.x, frame.w)}`, `top:${percent(rect.y, frame.y, frame.h)}`];
  let startX = x1, startY = y1, endX = x2, endY = y2;
  if (rect.h === 0 && rect.w > 0) {
    const thickness = Math.max(1.2, line.emu / ctx.widthEmu * 100);
    styles.push(`width:${round(rect.w / frame.w * 100)}%`, `height:${round(thickness)}cqw`, 'transform:translateY(-50%)');
    startY = endY = 50;
  } else if (rect.w === 0 && rect.h > 0) {
    const thickness = Math.max(1.2, line.emu / ctx.widthEmu * 100);
    styles.push(`width:${round(thickness)}cqw`, `height:${round(rect.h / frame.h * 100)}%`, 'transform:translateX(-50%)');
    startX = endX = 50;
  } else if (rect.w > 0 && rect.h > 0) {
    styles.push(`width:${round(rect.w / frame.w * 100)}%`, `height:${round(rect.h / frame.h * 100)}%`);
  } else {
    return '';
  }
  let svg = `<svg style="display:block;width:100%;height:100%;overflow:visible">${defs}<line x1="${startX}%" y1="${startY}%" x2="${endX}%" y2="${endY}%" ${stroke}${markerStart}${markerEnd}/></svg>`;
  const preset = child(properties, 'prstGeom');
  const route = /^(bent|curved)Connector([2-5])$/.exec(attr(preset, 'prst'));
  if (route && rect.w && rect.h) {
    const guides = children(child(preset, 'avLst'), 'gd');
    const adj = i => number(attr(guides.find(g => attr(g, 'name') === 'adj' + i), 'fmla').replace(/^val +/, ''), 50000) / 1000;
    const x = adj(1), y = adj(2), z = adj(3);
    const bends = {
      2: 'H100 V100', 3: 'H' + x + ' V100 H100',
      4: 'H' + x + ' V' + y + ' H100 V100', 5: 'H' + x + ' V' + y + ' H' + z + ' V100 H100',
    };
    const path = route[1] === 'bent' ? bends[route[2]]
      : route[2] === '2' ? 'C50 0 100 50 100 100'
      : route[2] === '3' ? `C${x / 2} 0 ${x} 25 ${x} 50 S${(100 + x) / 2} 100 100 100`
      : 'C' + x + ' 0 ' + x + ' 100 100 100';
    const flip = 'translate(' + x1 + ' ' + y1 + ') scale(' + (rect.flipH ? -1 : 1) + ' ' + (rect.flipV ? -1 : 1) + ')';
    svg = `<svg viewBox="0 0 100 100" preserveAspectRatio="none" style="display:block;width:100%;height:100%;overflow:visible">${defs}<path transform="${flip}" d="M0 0 ${path}" fill="none" vector-effect="non-scaling-stroke" ${stroke}${markerStart}${markerEnd}/></svg>`;
  }
  const shadow = shapeShadow(node, properties, ctx, true);
  if (shadow) styles.push('filter:drop-shadow(' + shadow + ')');
  if (rect.rot) styles.push('rotate:' + round(rect.rot) + 'deg');
  return `<div class="connector" style="${styles.join(';')}">${svg}</div>`;
}

function pathPoint(command) {
  const point = child(command, 'pt');
  return point ? [number(attr(point, 'x')), number(attr(point, 'y'))] : [0, 0];
}

function customPathData(path, rect) {
  const scaleX = rect.w / Math.max(1, number(attr(path, 'w'), rect.w));
  const scaleY = rect.h / Math.max(1, number(attr(path, 'h'), rect.h));
  const point = command => pathPoint(command).map((value, index) => round(value * (index ? scaleY : scaleX)));
  const commands = [];
  for (const command of children(path)) {
    if (command.localName === 'moveTo') {
      const [x, y] = point(command);
      commands.push(`M${x} ${y}`);
    } else if (command.localName === 'lnTo') {
      const [x, y] = point(command);
      commands.push(`L${x} ${y}`);
    } else if (command.localName === 'cubicBezTo') {
      const points = children(command, 'pt').map(item => [number(attr(item, 'x')) * scaleX, number(attr(item, 'y')) * scaleY]);
      if (points.length >= 3) commands.push(`C${points.slice(0, 3).map(([x, y]) => `${round(x)} ${round(y)}`).join(' ')}`);
    } else if (command.localName === 'quadBezTo') {
      const points = children(command, 'pt').map(item => [number(attr(item, 'x')) * scaleX, number(attr(item, 'y')) * scaleY]);
      if (points.length >= 2) commands.push(`Q${points.slice(0, 2).map(([x, y]) => `${round(x)} ${round(y)}`).join(' ')}`);
    } else if (command.localName === 'close') {
      commands.push('Z');
    }
  }
  return commands.join(' ');
}

function customGeometryHtml(geometry, text, fill, stroke, rect, frame) {
  const list = first(geometry, 'pathLst');
  const paths = children(list, 'path');
  if (!paths.length) return '';
  const fillStyle = fill?.background && /^(?:#|rgba?\()/i.test(fill.background) ? fill.background : 'none';
  const strokeStyle = stroke?.color || 'none';
  const strokeWidth = stroke ? Math.max(0.5, stroke.emu) : 0;
  const content = paths.map(path => {
    const data = customPathData(path, rect);
    if (!data) return '';
    const pathFill = attr(path, 'fill') === 'none' || fillStyle === 'transparent' ? 'none' : fillStyle;
    const pathStroke = attr(path, 'stroke') === 'false' || !stroke ? 'none' : strokeStyle;
    const dash = stroke?.dash ? dashArray(stroke.dash, Math.max(0.5, stroke.emu / Math.max(1, attr(path, 'w') || rect.w))) : '';
    return `<path d="${data}" fill="${escape(pathFill)}" stroke="${escape(pathStroke)}" stroke-width="${round(strokeWidth)}"${dash ? ` stroke-dasharray="${dash}"` : ''} stroke-linejoin="round" stroke-linecap="round"/>`;
  }).join('');
  if (!content) return '';
  const overlay = text?.html
    ? `<div class="shape-text" style="${text.css}">${text.html}</div>` : '';
  return `<div class="shape custom-geometry" style="${positionStyle(rect, frame)};overflow:visible"><svg viewBox="0 0 ${round(rect.w)} ${round(rect.h)}" preserveAspectRatio="none">${content}</svg>${overlay}</div>`;
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

// Normalized outlines keep text independent of the SVG viewport.
const presetPaths = new Map(Object.entries({
  triangle: '50,0 100,100 0,100', rtTriangle: '0,0 100,100 0,100',
  diamond: '50,0 100,50 50,100 0,50',
  pentagon: '50,0 100,38 81,100 19,100 0,38',
}));

function polygonClip(points) {
  return points.split(' ').map(pair => pair.replace(',', '% ') + '%').join(', ');
}

function polygonTextInset(kind, points) {
  const vertices = points.split(' ').map(pair => pair.split(',').map(Number));
  if (kind === 'triangle') return '50% 25% 0';
  if (kind === 'rtTriangle') return '50% 50% 0 0';
  if (kind === 'diamond' || kind === 'flowChartDecision') return '25%';
  if (kind === 'pentagon') return '38% 19% 10%';
  if (kind === 'chevron') return '0 ' + vertices[5][0] + '%';
  if (kind.endsWith('Arrow')) {
    const [x,y] = vertices[0];
    // The text box extends into the head up to the slanted edge at shaft height.
    if (kind === 'rightArrow') return y + '% ' + (100-x)*(1-y/50) + '% ' + y + '% 0';
    if (kind === 'leftArrow') return y + '% 0 ' + y + '% ' + x*(1-y/50) + '%';
    if (kind === 'upArrow') return y + '% ' + x + '% 0';
    if (kind === 'downArrow') return '0 ' + x + '% ' + (100-y) + '%';
    if (kind === 'leftRightArrow') return y + '% ' + (100-x) + '%';
    return (100-y) + '% ' + x + '%';
  }
  return '0 ' + vertices[0][0] + '%';
}

function presetOutline(kind, preset, rect) {
  if (!rect?.w || !rect.h) return null;
  const guides = children(child(preset, 'avLst'), 'gd');
  const adjust = (name, fallback) => {
    const formula = attr(guides.find(g => attr(g, 'name') === name), 'fmla');
    const value = /^val\s+(-?\d+)$/.exec(formula);
    return value ? Math.max(0, Number(value[1]) / 100000) : fallback;
  };
  // DrawingML bevels and arrowhead lengths use the shorter side as their unit.
  const short = Math.min(rect.w, rect.h);
  const inset = round(Math.min(50, 100 * short / rect.w * adjust('adj', kind === 'chevron' ? .5 : .25)));
  const far = round(100 - inset);
  if (kind === 'hexagon') return `${inset},0 ${far},0 100,50 ${far},100 ${inset},100 0,50`;
  if (kind === 'trapezoid') return `${inset},0 ${far},0 100,100 0,100`;
  if (kind === 'parallelogram') return `${inset},0 100,0 ${far},100 0,100`;
  if (kind === 'chevron') return `0,0 ${far},0 100,50 ${far},100 0,100 ${inset},50`;
  if (!/^(right|left|up|down|leftRight|upDown)Arrow$/.test(kind)) {
    return presetPaths.get(kind === 'flowChartDecision' ? 'diamond' : kind);
  }
  const vertical = /^(up|down)/.test(kind);
  const double = kind === 'leftRightArrow' || kind === 'upDownArrow';
  const length = Math.min(double ? 50 : 100, 100 * short / (vertical ? rect.h : rect.w) * adjust('adj2', .5));
  const x = 100 - length, y = 50 * (1 - Math.min(1, adjust('adj1', .5)));
  const points = [[x,y],[x,0],[100,50],[x,100],[x,100-y]];
  if (double) points.push([length,100-y],[length,100],[0,50],[length,0],[length,y]);
  else points.push([0,100-y],[0,y]);
  return points.map(([a,b]) => {
    if (kind === 'leftArrow' || kind === 'upArrow') a = 100 - a;
    return (vertical ? [b,a] : [a,b]).map(round).join(',');
  }).join(' ');
}

async function shapeHtml(node, ctx, frame, depth = 0) {
  if (!node || depth > MAX_GROUP_DEPTH) return '';
  if (ctx.count > MAX_SHAPES_PER_SLIDE) { ctx.truncated = true; return ''; }
  if (node.localName === 'AlternateContent') {
    const choices = [...children(node, 'Choice'), ...children(node, 'Fallback')];
    for (const choice of choices) {
      const inner = children(choice)[0];
      if (!inner) continue;
      const html = await shapeHtml(inner, ctx, frame, depth + 1);
      if (html) return html;
    }
    return '';
  }
  const nonVisual = children(node).find(item => item.localName.startsWith('nv'));
  if (flag(attr(child(nonVisual, 'cNvPr'), 'hidden'))) return '';
  ctx.count++;
  if (node.localName === 'grpSp') {
    const rect = groupRect(first(first(node, 'grpSpPr'), 'xfrm'));
    if (!rect) return '';
    const nested = { x: rect.childX, y: rect.childY, w: rect.childW, h: rect.childH,
      mirrored: !!frame.mirrored !== (rect.flipH !== rect.flipV) };
    const inner = [];
    for (const item of children(node)) {
      if (item.localName === 'nvGrpSpPr' || item.localName === 'grpSpPr') continue;
      inner.push(await shapeHtml(item, ctx, nested, depth + 1));
    }
    // Child percentages already map the source frame. Keep font sizes in points.
    return '<div class="group" style="' + positionStyle(rect, frame) + '">' + inner.join('') + '</div>';
  }
  if (node.localName === 'pic') { ctx.images++; return pictureHtml(node, ctx, frame); }
  if (node.localName === 'cxnSp') return connectorHtml(node, ctx, frame);
  if (node.localName === 'graphicFrame') {
    const rect = rectOf(child(node, 'xfrm'));
    const table = first(node, 'tbl');
    if (table) return slideTableHtml(table, ctx, frame, rect);
    return chartHtml(node, ctx, frame, rect);
  }
  if (node.localName !== 'sp') return '';

  const properties = first(node, 'spPr');
  const placeholder = first(node, 'ph');
  // A placeholder inherits geometry/defaults from the next layer up, never from
  // itself: layout slots fall back to the master, slide slots to layout/master.
  let inherited = null;
  for (const sheet of [ctx.layout, ctx.master]) {
    const candidate = ctx.placeholder(sheet, placeholder);
    if (candidate && candidate !== node) { inherited = candidate; break; }
  }
  const rect = rectOf(first(properties, 'xfrm')) || rectOf(first(first(inherited, 'spPr'), 'xfrm'));
  const geometry = attr(first(properties, 'prstGeom'), 'prst') || attr(first(first(inherited, 'spPr'), 'prstGeom'), 'prst');
  const fill = fillValue(properties, node, ctx) || fillValue(first(inherited, 'spPr'), inherited, ctx);
  const stroke = lineValue(properties, node, ctx) || lineValue(first(inherited, 'spPr'), inherited, ctx);
  const text = shapeText(node, ctx, inherited);
  // Office mirrors the outline but preserves glyph handedness. A vertical
  // reflection thus rotates text by 180 degrees. Two reflections cancel.
  if (text?.html && rect && (!!frame.mirrored !== (rect.flipH !== rect.flipV))) {
    const layout = text.css ? 'min-width:0' : 'position:absolute;inset:0';
    text.html = '<div style="transform:scaleX(-1);' + layout + '">' + text.html + '</div>';
  }
  let image = '';
  const blip = child(properties, 'blipFill');
  if (blip && ++ctx.images <= 80) {
    const { source } = await pictureSource(blip, ctx);
    if (source) image = '<div style="position:absolute;inset:0;overflow:hidden;border-radius:inherit">' + pictureImage(source, blip) + '</div>';
  }
  const custom = first(properties, 'custGeom') || first(first(inherited, 'spPr'), 'custGeom');
  const customShape = custom && rect ? customGeometryHtml(custom, text, fill, stroke, rect, frame) : '';
  if (customShape) return customShape;
  const points = presetOutline(geometry, child(properties, 'prstGeom') || first(inherited, 'prstGeom'), rect);
  if (points && rect) {
    const clip = polygonClip(points);
    const dash = stroke?.dash ? ' stroke-dasharray="' + stroke.dash.map(n => round(n * stroke.emu / ctx.widthEmu * 100) + 'cqw').join(' ') + '"' : '';
    const shadow = shapeShadow(node, properties, ctx, true);
    const filter = shadow ? 'filter:drop-shadow(' + shadow + ');' : '';
    const background = fill?.background || 'transparent';
    const edge = stroke ? `<svg viewBox="0 0 100 100" preserveAspectRatio="none" style="position:absolute;inset:0;width:100%;height:100%;overflow:visible"><polygon points="${points}"${dash} fill="none" stroke="${stroke.color}" stroke-width="${round(stroke.emu / ctx.widthEmu * 100)}cqw" vector-effect="non-scaling-stroke"/></svg>` : '';
    return `<div class="shape" style="${positionStyle(rect, frame)};${filter}"><div style="position:absolute;inset:0;background:${background};clip-path:polygon(${clip})">${image}</div>${edge}<div style="position:absolute;inset:${polygonTextInset(geometry, points)};${text?.css || ''}">${text?.html || ''}</div></div>`;
  }
  const styles = [positionStyle(rect, frame).replace(/;$/, ''), 'overflow:visible'];
  if (fill?.background) styles.push(`background:${fill.background}`);
  decorate(styles, node, properties, stroke, ctx);
  if (geometry === 'ellipse') styles.push('border-radius:50%');
  else if (geometry === 'roundRect') styles.push(`border-radius:${round(roundRectRadius(first(properties, 'prstGeom') || first(first(inherited, 'spPr'), 'prstGeom'), rect) / ctx.widthEmu * 100)}cqw`);
  if (image) {
    const label = text ? '<div style="position:absolute;inset:0;' + text.css + '">' + text.html + '</div>' : '';
    return '<div class="shape" style="' + styles.join(';') + '">' + image + label + '</div>';
  }
  if (text?.grow && rect) styles.push('min-height:' + round(rect.h / frame.h * 100) + '%', 'height:auto');
  if (text?.css) styles.push(text.css.replace(/;$/, ''));
  return `<div class="shape" style="${styles.join(';')}">${text?.html || ''}</div>`;
}

// ---------------------------------------------------------------------------
// Slide assembly
// ---------------------------------------------------------------------------

// PowerPoint treats a slide's ctrTitle as filling the layout's title slot.
const PLACEHOLDER_ALIASES = { ctrTitle: 'title' };
const placeholderType = element => attr(element, 'type') || 'body';
const placeholderKey = node => {
  const element = first(node, 'ph');
  if (!element) return '';
  return (PLACEHOLDER_ALIASES[placeholderType(element)] || placeholderType(element)) + ':' + attr(element, 'idx');
};

// Layout and master placeholders carry prompt strings as editing affordances;
// they define geometry and defaults, not visible slide content.
const PROMPT_PATTERN = /click to (?:edit|add)|单击此处|点击此处|在此输入|在此添加/i;
function isPromptPlaceholder(shape) {
  const element = first(shape, 'ph');
  if (!element) return false;
  const body = first(shape, 'txBody');
  const text = descendants(body, 't').map(item => item.textContent).join('').trim();
  return !text || PROMPT_PATTERN.test(text);
}

function placeholderLookup(sheet) {
  const tree = first(sheet, 'spTree');
  const exact = new Map(), byType = new Map();
  for (const shape of children(tree, 'sp')) {
    const element = first(shape, 'ph');
    if (!element) continue;
    const type = PLACEHOLDER_ALIASES[placeholderType(element)] || placeholderType(element);
    if (!byType.has(type)) byType.set(type, shape);
    exact.set(type + ':' + attr(element, 'idx'), shape);
  }
  return { exact, byType };
}

function findPlaceholder(sheet, element) {
  if (!sheet || !element) return null;
  const type = PLACEHOLDER_ALIASES[placeholderType(element)] || placeholderType(element);
  return sheet.exact.get(type + ':' + attr(element, 'idx')) || sheet.byType.get(type) || null;
}

async function slideBackground(ctx, content, layout, master) {
  for (const sheet of [content, layout, master]) {
    const background = first(sheet, 'bg');
    if (!background) continue;
    const properties = first(background, 'bgPr');
    if (properties) {
      const solid = colorOf(first(properties, 'solidFill'), ctx);
      if (solid) return `background:${cssColor(solid)};`;
      const gradient = gradientValue(first(properties, 'gradFill'), ctx);
      if (gradient) return `background:${gradient};`;
      const blipFill = first(properties, 'blipFill');
      if (blipFill) {
        const { source } = await pictureSource(blipFill, ctx);
        if (source) return `background:#ffffff url("${source}") center/cover no-repeat;`;
      }
    }
    const reference = first(background, 'bgRef');
    if (reference) {
      const index = number(attr(reference, 'idx'), 1001);
      const entry = index >= 1001 ? ctx.theme.backgroundFills[index - 1001] : ctx.theme.fills[index - 1];
      const gradient = gradientValue(first(entry, 'gradFill'), ctx);
      if (gradient) return `background:${gradient};`;
      const solid = colorOf(first(entry, 'solidFill'), ctx) || colorElement(children(reference)[0], ctx);
      if (solid) return `background:${cssColor(solid)};`;
    }
  }
  return 'background:#ffffff;';
}

async function renderSlides(reader, sections) {
  const presentation = await reader.xml('ppt/presentation.xml');
  const relations = await reader.relationships('ppt/presentation.xml');
  const stylePath = [...relations.values()].find(path => /\/tableStyles\.xml$/.test(path));
  const tableStyles = stylePath ? rootOf(await reader.xml(stylePath, true)) : null;
  const now = new Date();
  const firstNumber = number(attr(rootOf(presentation), 'firstSlideNum'), 1);
  const defaultMaster = [...relations.values()].find(value => /slideMasters\/[^/]+\.xml$/.test(value));
  const size = first(presentation, 'sldSz');
  const widthEmu = Math.max(1, number(attr(size, 'cx'), 9144000));
  const heightEmu = Math.max(1, number(attr(size, 'cy'), 5143500));
  const slideIds = descendants(presentation, 'sldId');

  const layoutCache = new Map(), masterCache = new Map();
  const emptyTheme = await loadTheme(reader);
  async function loadMaster(target) {
    if (!target) return { sheet: null, placeholders: null, target: '', theme: emptyTheme };
    if (!masterCache.has(target)) {
      const sheet = rootOf(await reader.xml(target, true));
      masterCache.set(target, { theme: await loadTheme(reader, target, sheet), sheet, placeholders: placeholderLookup(sheet), target });
    }
    return masterCache.get(target);
  }
  async function loadLayout(target) {
    if (!target) return { sheet: null, placeholders: null, relations: new Map(), master: { sheet: null, placeholders: null } };
    if (!layoutCache.has(target)) {
      const sheet = rootOf(await reader.xml(target, true));
      const sheetRelations = await reader.relationships(target, true);
      const masterTarget = [...sheetRelations.values()].find(value => /slideMasters\/[^/]+\.xml$/.test(value));
      layoutCache.set(target, { sheet, placeholders: placeholderLookup(sheet), relations: sheetRelations, master: await loadMaster(masterTarget) });
    }
    return layoutCache.get(target);
  }

  const body = [];
  let truncated = false;
  for (const [index, slide] of slideIds.slice(0, MAX_SLIDES).entries()) {
    const target = relations.get(attr(slide, 'r:id'));
    if (!target) continue;
    const content = rootOf(await reader.xml(target, true));
    if (!content) continue;
    const slideRelations = await reader.relationships(target, true);
    const layoutTarget = [...slideRelations.values()].find(value => /slideLayouts\/[^/]+\.xml$/.test(value));
    const layout = await loadLayout(layoutTarget);
    const master = layout.master;

    const state = { count: 0, images: 0, truncated: false };
    const ctx = {
      theme: master.target ? master.theme : (await loadMaster(defaultMaster)).theme,
      now, tableStyles, defaultText: child(rootOf(presentation), 'defaultTextStyle'),
      widthEmu, heightEmu, widthPoints: widthEmu / 12700, slideNumber: index + firstNumber,
      relations: new Map(), image: reader.image, xml: reader.xml,
      layout: layout.placeholders, master: master.placeholders, masterSheet: master.sheet,
      placeholder: findPlaceholder, autofit: 1, shape: null, phColor: '', ...state,
    };
    // Each layer resolves only its own relationships; a layout or master shape
    // must never borrow the slide's picture targets or counters.
    const layer = relations => Object.assign(ctx, { relations, count: state.count, images: state.images, truncated: state.truncated });
    const slideKeys = new Set(children(first(content, 'spTree'), 'sp').map(placeholderKey).filter(Boolean));
    // Inheritance is by placeholder type: a slide's ctrTitle fills the layout's
    // title slot, and a layout's date slot replaces the master's even when the
    // two use different indices.
    const pieces = [];
    const showMasterShapes = flag(attr(content, 'showMasterSp'), true) && flag(attr(layout.sheet, 'showMasterSp'), true);
    const frame = { x: 0, y: 0, w: widthEmu, h: heightEmu };
    if (showMasterShapes && master.sheet) {
      const masterRelations = await reader.relationships(master.target, true);
      layer(masterRelations);
      for (const shape of children(first(master.sheet, 'spTree'))) {
        if (shape.localName === 'nvGrpSpPr' || shape.localName === 'grpSpPr') continue;
        const key = placeholderKey(shape);
        // A master placeholder is only a prompt slot; visible content comes from
        // the layout or the slide. PowerPoint hides it when the layout does not
        // declare that slot, so it is never drawn directly on the slide.
        if (key || isPromptPlaceholder(shape)) continue;
        pieces.push(await shapeHtml(shape, ctx, frame));
        state.count = ctx.count; state.images = ctx.images; state.truncated ||= ctx.truncated;
      }
    }
    if (layout.sheet) {
      layer(layout.relations);
      for (const shape of children(first(layout.sheet, 'spTree'))) {
        if (shape.localName === 'nvGrpSpPr' || shape.localName === 'grpSpPr') continue;
        const key = placeholderKey(shape);
        // Layout date and number fields are examples until instantiated on a slide.
        if (key && /^(dt|sldNum|ftr):/.test(key) && first(shape, 'fld')) continue;
        if (key && (slideKeys.has(key) || isPromptPlaceholder(shape))) continue;
        pieces.push(await shapeHtml(shape, ctx, frame));
        state.count = ctx.count; state.images = ctx.images; state.truncated ||= ctx.truncated;
      }
    }
    layer(slideRelations);
    for (const shape of children(first(content, 'spTree'))) {
      if (shape.localName === 'nvGrpSpPr' || shape.localName === 'grpSpPr') continue;
      pieces.push(await shapeHtml(shape, ctx, frame));
      state.count = ctx.count; state.images = ctx.images; state.truncated ||= ctx.truncated;
    }
    truncated ||= state.truncated || ctx.count > MAX_SHAPES_PER_SLIDE || ctx.images > 80;
    const background = await slideBackground(ctx, content, layout.sheet, master.sheet);
    body.push(`<section class="slide-page"><h2>${index + 1}</h2><div class="slide" style="aspect-ratio:${widthEmu}/${heightEmu};${background}">${pieces.join('')}</div></section>`);
  }
  truncated ||= slideIds.length > MAX_SLIDES;
  return { html: body.join(''), truncated };
}

module.exports = { renderSlides };
