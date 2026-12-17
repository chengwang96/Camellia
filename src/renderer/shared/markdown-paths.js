'use strict';

// Markdown treats a backslash as an escape, which silently changes a Windows
// path such as `C:\work\.tmp\plot.png` into `C:\work.tmp\plot.png`. Markdown
// authors and engines commonly write those paths as-is, so keep backslashes
// only for path-like destinations and normalize them before link validation.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CamelliaMarkdownPaths = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  const scheme = /^[a-z][a-z\d+.-]*:/i;

  // A Windows drive path, UNC path or relative path that visibly uses
  // backslashes as separators. A relative destination needs at least one
  // separator before a name character, so ordinary Markdown escapes such as
  // `foo\(bar\)` keep their standard meaning.
  function windowsPath(value) {
    const source = String(value || '');
    if (!source.includes('\\')) return false;
    if (/^[a-z]:[\\/]/i.test(source) || /^\\\\/.test(source)) return true;
    if (scheme.test(source) || source.startsWith('//')) return false;
    return /\\[a-z0-9]/i.test(source);
  }

  function preserveDestination(parser) {
    const parse = parser.helpers.parseLinkDestination;
    parser.helpers.parseLinkDestination = function (source, start, max) {
      const result = parse(source, start, max);
      if (!result.ok) return result;
      const angle = source.charCodeAt(start) === 0x3c;
      const raw = source.slice(start + (angle ? 1 : 0), result.pos - (angle ? 1 : 0));
      if (windowsPath(raw)) result.str = raw;
      return result;
    };
    const normalize = parser.normalizeLink;
    parser.normalizeLink = value => windowsPath(value)
      ? normalize(value.replace(/\\ /g, ' ').replace(/\\/g, '/'))
      : normalize(value);
  }

  return { windowsPath, preserveDestination };
});
