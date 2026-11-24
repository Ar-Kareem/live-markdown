// Markdown preview that reproduces OpenReview's pipeline as closely as possible.
// Source of truth: github.com/openreview/openreview-web
//   - client/view.js            setupMarked()      (marked options + renderer overrides)
//   - app/AppInit.js            DOMPurify config    (tag allowlist + attribute hook)
//   - lib/mathjax-config.js     MathJax config
//   - components/MarkdownPreviewTab.js  DOMPurify.sanitize(marked(value)), then MathJax.typeset
// Same library versions as OpenReview: marked 15.0.6, DOMPurify 3.4.17, MathJax 3.2.2 (tex-chtml-full).
// Note that math is typeset AFTER markdown runs, so markdown can eat parts of your TeX
// (e.g. `_a_` becomes italics, `\\` becomes `\`), exactly like on OpenReview.
(function () {
  'use strict';

  const md = window.marked.marked;

  // jQuery's $('<div />').text(s).html(), used by OpenReview to escape
  const escapeDiv = document.createElement('div');
  const asText = (s) => { escapeDiv.textContent = s; return escapeDiv.innerHTML; };

  // ---- client/view.js: setupMarked() ----
  const renderer = new window.marked.Renderer();
  renderer.image = function ({ href, title, text }) {
    if (href.startsWith('/images/')) {
      const titleAttr = title ? 'title="' + title + '" ' : '';
      const classAttr = href.endsWith('_icon.svg') ? 'class="icon" ' : '';
      return '<img src="https://openreview.net' + href + '" alt="' + text + '" ' + titleAttr + classAttr + '/>';
    }
    // external images are NOT shown on OpenReview; the tag is printed as text
    return asText('<img src="' + href + '" alt="' + text + '" title="' + title + '">');
  };
  renderer.checkbox = function ({ checked }) {
    return checked ? '[x]' : '[ ]';
  };
  renderer.html = function ({ text }) {
    // raw HTML is escaped and printed literally
    return asText(text);
  };
  md.setOptions({
    breaks: false,
    gfm: true,
    langPrefix: 'language-',
    renderer,
  });

  // ---- app/AppInit.js: DOMPurify config ----
  const allowedHtmlTags = [
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'div', 'span', 'blockquote', 'pre', 'hr',
    'section', 'article', 'header', 'footer', 'figure', 'figcaption', 'details', 'summary',
    'a', 'b', 'i', 'em', 'strong', 'u', 's', 'strike', 'del', 'ins', 'sub', 'sup', 'small',
    'mark', 'code', 'kbd', 'samp', 'var', 'abbr', 'cite', 'q', 'br', 'wbr',
    'ul', 'ol', 'li', 'dl', 'dt', 'dd',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
    'img',
  ];
  DOMPurify.setConfig({ ALLOWED_TAGS: allowedHtmlTags });
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
    node.removeAttribute?.('style');
    node.removeAttribute?.('action');
    node.removeAttribute?.('formaction');
  });

  // ---- render + typeset ----
  // MathJax must not run concurrently, so renders are serialized. Each preview
  // element keeps only its newest pending source.
  const pending = new Map(); // target element -> src
  let running = false;

  async function pump() {
    if (running) return;
    running = true;
    while (pending.size) {
      const [target, src] = pending.entries().next().value;
      pending.delete(target);
      const html = src ? DOMPurify.sanitize(md(src)) : '<em>Nothing to preview</em>';
      const MJ = window.MathJax;
      if (MJ && MJ.typesetClear) MJ.typesetClear([target]);
      target.innerHTML = html;
      if (MJ && MJ.startup && MJ.startup.promise) {
        try {
          await MJ.startup.promise;
          if (!pending.has(target)) {
            await MJ.typesetPromise([target]);
            if (!pending.has(target) && onIssues) onIssues(target, src, analyze(src, target));
          }
        } catch (e) {
          console.warn('Could not typeset TeX content', e);
        }
      }
    }
    running = false;
  }

  // ---- TeX checks ----
  // OpenReview runs markdown BEFORE MathJax, so markdown escapes (\, \{ \\ \( ...)
  // and emphasis (_ *) can change the TeX. We find the math the author intended in
  // the source, and compare it with the math MathJax actually found in the preview.

  const blank = (s) => s.replace(/[^\n]/g, ' ');
  function maskCode(src) {
    return src
      .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\1[`~]*[ \t]*(?=\n|$)|$)/gm, blank)
      .replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, blank);
  }

  // Math as the author meant it, in source order: {delim, tex, start, end}
  function findMath(src) {
    const masked = maskCode(src);
    const re = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$((?:\\.|[^$\\])+?)\$/g;
    const out = [];
    let m;
    while ((m = re.exec(masked))) {
      const delim = m[1] != null ? '$$' : m[2] != null ? '\\[' : m[3] != null ? '\\(' : '$';
      const inner = src.slice(m.index, m.index + m[0].length).slice(delim.length, -delim.length);
      if (/\n[ \t]*\n/.test(inner)) { re.lastIndex = m.index + 1; continue; } // math can't span paragraphs
      out.push({ delim, tex: inner, start: m.index, end: m.index + m[0].length });
    }
    return out;
  }

  const ALREADY_ESCAPED = /\\\\[!-\/:-@\[-`{-~]|\\[_*]/;
  const norm = (t) => t.replace(/\s+/g, ' ').trim();
  const lineOf = (src, pos) => src.slice(0, pos).split('\n').length;

  function analyze(src, target) {
    const doc = window.MathJax && MathJax.startup && MathJax.startup.document;
    if (!doc || !doc.getMathItemsWithin) return null;
    const found = new Map();
    for (const item of doc.getMathItemsWithin(target)) {
      const k = norm(item.math);
      found.set(k, (found.get(k) || 0) + 1);
    }
    const issues = [];
    for (const m of findMath(src)) {
      const base = { line: lineOf(src, m.start), start: m.start, end: m.end, tex: m.tex };
      if (m.delim === '\\[') {
        issues.push({ ...base, msg: '\\[ … \\] is not math on OpenReview (markdown turns \\[ into [). Use $$ … $$.' });
      } else if (m.delim === '\\(') {
        issues.push({ ...base, msg: '\\( … \\) is not math on OpenReview (markdown turns \\( into (). Use $ … $.' });
      } else {
        // Accept the math as written, or, if the author already escaped it for
        // OpenReview (\\, \_ ...), the TeX that remains after markdown unescapes it.
        const asWritten = norm(m.tex);
        const unescaped = norm(m.tex.replace(/\\([!-\/:-@\[-`{-~])/g, '$1'));
        const k = found.get(asWritten) ? asWritten
          : ALREADY_ESCAPED.test(m.tex) && found.get(unescaped) ? unescaped : null;
        if (k) { found.set(k, found.get(k) - 1); continue; }
        const culprits = [...new Set((m.tex.match(/\\[!-\/:-@\[-`{-~]|[_*]/g) || []))].slice(0, 6);
        issues.push({
          ...base,
          msg: 'Markdown changes this math before MathJax sees it' +
            (culprits.length ? ' (check ' + culprits.join(' ') + ')' : '') + '.',
        });
      }
    }
    return issues;
  }

  // Escape math so that markdown hands MathJax exactly the TeX that was written.
  function escapeTex(tex) {
    return tex.replace(/\\([!-\/:-@\[-`{-~])|([_*])/g, (all, p, u) => {
      if (u) return '\\' + u;
      if (p === '\\') return '\\\\\\\\'; // \\ (TeX line break) -> \\\\
      return '\\\\' + (p === '_' || p === '*' ? '\\' + p : p);
    });
  }
  // Rewrite only the math listed in `issues`; everything else already renders right.
  function safeForOpenReview(src, issues) {
    let out = '', last = 0;
    const bad = new Set((issues || []).map((i) => i.start));
    for (const m of findMath(src)) {
      if (!bad.has(m.start)) continue;
      const delim = m.delim === '\\[' ? '$$' : m.delim === '\\(' ? '$' : m.delim;
      out += src.slice(last, m.start) + delim + escapeTex(m.tex) + delim;
      last = m.end;
    }
    return out + src.slice(last);
  }

  let onIssues = null;
  window.TexCheck = {
    findMath, safeForOpenReview,
    onIssues(fn) { onIssues = fn; },
  };

  window.renderMarkdown = function (src, target) {
    pending.set(target, src);
    pump();
  };
})();
