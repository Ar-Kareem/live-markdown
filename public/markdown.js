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
  const shown = new WeakMap(); // target element -> src it currently shows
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
      shown.set(target, src);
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

  // ---- preview position -> source position (double-click in the preview) ----
  // Every top-level block of the preview comes from one top-level markdown token. Rendering
  // the tokens one at a time tells how many blocks each makes, so each block gets its source range.
  const significant = (nodes) => Array.from(nodes).filter((n) => n.nodeType === 1 || (n.nodeType === 3 && n.textContent.trim()));
  function blockRanges(src, target) {
    try {
      const tokens = window.marked.lexer(src);
      const blocks = significant(target.childNodes);
      const tpl = document.createElement('template');
      const out = [];
      let pos = 0;
      for (const t of tokens) {
        const start = src.indexOf(t.raw, pos);
        if (start < 0) return null;
        pos = start + t.raw.length;
        if (t.type === 'space' || t.type === 'def') continue;
        tpl.innerHTML = DOMPurify.sanitize(window.marked.parser([t]));
        for (let i = significant(tpl.content.childNodes).length; i > 0; i--) {
          out.push({ node: blocks[out.length], start, end: pos });
        }
      }
      return out.length === blocks.length ? out : null;
    } catch (_) {
      return null;
    }
  }

  function caretAt(x, y) {
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      return p && { node: p.offsetNode, offset: p.offset };
    }
    const r = document.caretRangeFromPoint && document.caretRangeFromPoint(x, y);
    return r && { node: r.startContainer, offset: r.startOffset };
  }

  const occurrences = (text, word) => {
    const out = [];
    for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) out.push(i);
    return out;
  };

  // Source range {start, end} for a point in the preview `target`, or null.
  // `el` is the clicked element, `word` the text the double-click selected.
  function previewToSource(target, x, y, el, word) {
    const src = shown.get(target);
    if (src == null) return null;
    const blocks = blockRanges(src, target);
    const inBlock = (n) => blocks && blocks.find((b) => b.node === n || b.node.contains(n));
    const whole = { node: target, start: 0, end: src.length };

    // a formula: the n-th typeset formula in the block is the n-th $…$ / $$…$$ in its source
    const mjx = el && el.closest && el.closest('mjx-container');
    if (mjx) {
      const b = inBlock(mjx) || whole;
      const all = Array.from(b.node.querySelectorAll ? b.node.querySelectorAll('mjx-container') : []);
      const maths = findMath(src).filter((m) => (m.delim === '$' || m.delim === '$$') && m.start >= b.start && m.end <= b.end);
      const i = all.indexOf(mjx);
      if (i >= 0 && maths.length === all.length) {
        const m = maths[i];
        return { start: m.start + m.delim.length, end: m.end - m.delim.length };
      }
      return { start: b.start, end: b.start };
    }

    const caret = caretAt(x, y);
    if (!caret || !target.contains(caret.node)) return null;
    const b = inBlock(caret.node) || whole;
    const seg = src.slice(b.start, b.end);
    const pre = document.createRange();
    pre.setStart(b.node, 0);
    pre.setEnd(caret.node, caret.offset);
    const before = pre.toString().length;
    const text = b.node.textContent || '';
    const guess = b.start + Math.round((before / (text.length || 1)) * seg.length);
    if (word) {
      // the k-th occurrence of the word in the block's text is (usually) the k-th in its source
      const inText = occurrences(text, word);
      const inSrc = occurrences(seg, word);
      if (inSrc.length) {
        let k = inText.findIndex((i) => before >= i && before <= i + word.length);
        if (k < 0) k = inText.findIndex((i) => i >= before);
        let at;
        if (inText.length === inSrc.length && k >= 0) at = b.start + inSrc[k];
        else at = b.start + inSrc.reduce((best, i) => (Math.abs(b.start + i - guess) < Math.abs(b.start + best - guess) ? i : best));
        return { start: at, end: at + word.length };
      }
    }
    return { start: guess, end: guess };
  }

  let onIssues = null;
  window.TexCheck = {
    findMath, safeForOpenReview,
    onIssues(fn) { onIssues = fn; },
  };

  window.previewToSource = previewToSource;

  window.renderMarkdown = function (src, target) {
    pending.set(target, src);
    pump();
  };
})();
