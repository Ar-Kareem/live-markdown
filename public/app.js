(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  // The password is only in the address bar until the app has loaded. The server adds a
  // <base href="/<password>/"> so relative URLs keep working; the password is remembered so
  // that opening the bare site address ("/") brings you back here.
  const TOKEN = decodeURIComponent(new URL(document.baseURI).pathname.split('/')[1] || '');
  try { localStorage.setItem('lm:token', TOKEN); } catch (_) { /* private mode */ }
  history.replaceState(null, '', '/' + location.hash);
  const linkFor = (token) => location.origin + '/' + encodeURIComponent(token) + '/';
  const AUTOSAVE_MS = 800;
  const TAB_MIME = 'application/x-lm-tab';
  const FILE_MIME = 'application/x-lm-file';

  // A "doc" is an open file: { name, saved, content, untitled, draftTimer, draftPending, scroll, sel }.
  // Docs live in editor groups (stacked vertically, like VS Code "split down"). Each group has
  // its own tabs, editor, preview, character count and TeX check. A doc is open in one group at a time.
  const state = {
    user: null,
    groups: [],    // { el, ed, gutter, mirror, preview, tabsEl, tabs: [doc], active: doc|null, size, tex }
    focused: null, // group
    files: [],
    folders: [],
    selDir: '',      // explorer folder new files go into ('' = top level)
    admin: false,
  };

  const prefs = Object.assign(
    { wrap: true, spell: true, preview: true, explorer: true, split: 0.5 },
    (() => { try { return JSON.parse(localStorage.getItem('lm:prefs')) || {}; } catch { return {}; } })(),
  );
  if (!prefs.v) { prefs.explorer = true; prefs.v = 2; } // the explorer is now shown by default
  const savePrefs = () => localStorage.setItem('lm:prefs', JSON.stringify(prefs));

  const allDocs = () => state.groups.flatMap((g) => g.tabs);
  const groupOf = (doc) => state.groups.find((g) => g.tabs.includes(doc)) || null;
  const findDoc = (name) => allDocs().find((d) => d.name === name) || null;
  const focusedDoc = () => (state.focused ? state.focused.active : null);
  const isDirty = (t) => (t.untitled ? t.content !== '' : t.content !== t.saved);
  // names are paths inside the user's folder: "notes.md", "reviews/rebuttal.md"
  const dirOf = (n) => (n.includes('/') ? n.slice(0, n.lastIndexOf('/')) : '');
  const baseOf = (n) => n.slice(n.lastIndexOf('/') + 1);
  const joinPath = (dir, n) => (dir ? dir + '/' + n : n);
  const inDir = (n, dir) => n === dir || n.startsWith(dir + '/');
  const displayName = (t) => (t.untitled ? baseOf(t.name).replace(/\.md$/, '') : baseOf(t.name));
  const nameTaken = (n) => state.files.some((f) => f.name === n) || allDocs().some((t) => t.name === n) ||
    state.folders.includes(n);

  // ---------- API ----------
  async function api(route, { method = 'GET', query = {}, body } = {}) {
    const qs = new URLSearchParams(query).toString();
    const res = await fetch('api/' + route + (qs ? '?' + qs : ''), {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try { data = await res.json(); } catch (_) { /* non-json */ }
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  // ---------- persistence of open tabs + layout (per user, in localStorage) ----------
  const lsKey = () => 'lm:session:' + state.user;
  function persistSession() {
    if (!state.user) return;
    localStorage.setItem(lsKey(), JSON.stringify({
      groups: state.groups.map((g) => ({
        tabs: g.tabs.map((t) => t.name), active: g.active && g.active.name, size: g.size,
      })),
      focused: state.groups.indexOf(state.focused),
    }));
  }
  function loadSession() {
    let s;
    try { s = JSON.parse(localStorage.getItem(lsKey())); } catch { s = null; }
    if (!s) return { groups: [], focused: 0 };
    if (!s.groups) return { groups: [{ tabs: s.tabs || [], active: s.active, size: 1 }], focused: 0 }; // old format
    return s;
  }

  // ---------- status ----------
  let statusTimer = null;
  function setStatus(text, kind = '') {
    const el = $('status');
    el.textContent = text;
    el.className = 'sb-item status ' + kind;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { el.textContent = ''; }, kind === 'error' ? 8000 : 2500);
  }

  // ---------- modal name prompt ----------
  function askName({ title, value = '', ok = 'OK', hint = '', raw = false, danger = false }) {
    return new Promise((resolve) => {
      const modal = $('modal'), input = $('modal-input'), form = $('modal-form');
      $('modal-title').textContent = title;
      $('modal-ok').textContent = ok;
      $('modal-ok').classList.toggle('danger', danger);
      $('modal-hint').textContent = hint;
      $('modal-hint').classList.toggle('warn', danger);
      input.value = value;
      modal.classList.remove('hidden');
      input.focus();
      // like VS Code: preselect the base name, not the extension
      const from = value.lastIndexOf('/') + 1;
      const dot = value.lastIndexOf('.');
      input.setSelectionRange(from, dot > from ? dot : value.length);

      const done = (result) => {
        modal.classList.add('hidden');
        form.onsubmit = null; $('modal-cancel').onclick = null; input.onkeydown = null; modal.onmousedown = null;
        resolve(result);
        if (state.focused) state.focused.ed.focus();
      };
      form.onsubmit = (e) => { e.preventDefault(); done(raw ? input.value.trim() : normalizeName(input.value)); };
      $('modal-cancel').onclick = () => done(null);
      input.onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); done(null); } };
      modal.onmousedown = (e) => { if (e.target === modal) done(null); };
    });
  }

  function normalizeName(n) {
    n = (n || '').trim();
    if (!n) return null;
    if (!/\.[A-Za-z0-9]+$/.test(n)) n += '.md';
    return n;
  }

  // Suggest a file name from the first line of text (VS Code does the same).
  function suggestName(t) {
    const first = (t.content.split('\n').find((l) => l.trim()) || '').replace(/^\s*#+\s*/, '');
    const slug = first.replace(/[^A-Za-z0-9 _().-]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60).replace(/^[^A-Za-z0-9_]+/, '');
    return (slug || t.name.replace(/\.md$/, '')) + '.md';
  }

  // ---------- context menu ----------
  function showMenu(x, y, items) {
    const ctx = $('ctx');
    ctx.innerHTML = '';
    for (const it of items) {
      if (it === '-') { ctx.appendChild(Object.assign(document.createElement('div'), { className: 'ctx-sep' })); continue; }
      const b = document.createElement('button');
      b.className = 'ctx-item';
      b.disabled = !!it.disabled;
      b.innerHTML = '<span></span><span class="ctx-hint"></span>';
      b.firstChild.textContent = it.label;
      b.lastChild.textContent = it.hint || '';
      b.onclick = () => { hideMenu(); it.action(); };
      ctx.appendChild(b);
    }
    ctx.classList.remove('hidden');
    const r = ctx.getBoundingClientRect();
    ctx.style.left = Math.min(x, innerWidth - r.width - 4) + 'px';
    ctx.style.top = Math.min(y, innerHeight - r.height - 4) + 'px';
  }
  function hideMenu() { $('ctx').classList.add('hidden'); }
  document.addEventListener('mousedown', (e) => { if (!$('ctx').contains(e.target)) hideMenu(); });
  window.addEventListener('blur', hideMenu);

  // ---------- user picker ----------
  async function showUserScreen() {
    $('app').classList.add('hidden');
    $('user-screen').classList.remove('hidden');
    $('user-error').textContent = '';
    const list = $('user-list');
    list.innerHTML = '<div class="muted">Loading…</div>';
    try {
      const { users, admin } = await api('users');
      state.admin = admin;
      // only the admin link can see every user, add users and hand out links
      $('admin-link').classList.toggle('hidden', !admin);
      $('new-user-form').classList.toggle('hidden', !admin);
      list.innerHTML = '';
      if (!users.length) list.innerHTML = '<div class="muted">No users yet — add one below.</div>';
      for (const u of users) {
        const row = document.createElement('div');
        row.className = 'user-row';
        const b = document.createElement('button');
        b.className = 'user-item';
        b.textContent = u;
        b.onclick = () => selectUser(u);
        const link = document.createElement('button');
        link.className = 'user-link';
        link.textContent = 'Copy link';
        link.title = `Copy a link that opens only "${u}" (it does not reveal the admin link)`;
        link.onclick = () => copyUserLink(u);
        row.append(b, link);
        if (admin) {
          const del = document.createElement('button');
          del.className = 'user-del';
          del.title = `Permanently delete "${u}" and all of their files`;
          del.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M2.5 4h11M6 4V2.5h4V4M4 4l.8 10h6.4L12 4M6.8 6.5v5M9.2 6.5v5"/></svg>';
          del.onclick = () => deleteUser(u);
          row.appendChild(del);
        }
        if (admin) {
          row.oncontextmenu = (e) => {
            e.preventDefault();
            showMenu(e.clientX, e.clientY, [
              { label: 'Copy Link for This User', action: () => copyUserLink(u) },
              { label: 'Reset Link…', action: () => copyUserLink(u, true) },
            ]);
          };
        }
        list.appendChild(row);
      }
    } catch (e) {
      list.innerHTML = '';
      $('user-error').textContent = e.message;
    }
  }

  async function copyLink(url, what) {
    const ok = await copyText(url);
    $('user-error').textContent = '';
    if (!ok) $('user-error').textContent = 'Copy failed — your browser blocked clipboard access';
    else setStatus('Copied ' + what);
    const note = $('user-note');
    if (note) { note.textContent = ok ? 'Copied ' + what + '.' : ''; clearTimeout(note.timer); note.timer = setTimeout(() => { note.textContent = ''; }, 3000); }
  }

  // A link that opens one user's project only. Its password is random and separate from the admin one.
  async function copyUserLink(u, reset = false) {
    if (!state.admin) return copyLink(linkFor(TOKEN), `link for ${u}`); // a user link can only share itself
    if (reset && !confirm(`Make a new link for "${u}"?\n\nThe old link for "${u}" will stop working.`)) return;
    try {
      const { token } = await api('share', { method: 'POST', body: { user: u, reset } });
      await copyLink(linkFor(token), (reset ? 'new ' : '') + `link for ${u}`);
    } catch (e) {
      $('user-error').textContent = e.message;
    }
  }
  // Permanently delete a user: their folder, drafts and share link. You must type the name.
  async function deleteUser(u) {
    const n = await (async () => {
      try { return (await api('files', { query: { user: u } })).files.length; } catch { return null; }
    })();
    const v = await askName({
      title: `Permanently delete "${u}"?`,
      ok: 'Delete forever',
      danger: true,
      raw: true,
      hint: `⚠ This PERMANENTLY deletes the user "${u}" and ` +
        (n === null ? 'all of their files' : `all ${n} of their file${n === 1 ? '' : 's'}`) +
        ` (data/${u}/), their autosaved drafts and their share link. It cannot be undone. ` +
        `Type ${u} to confirm.`,
    });
    if (v === null) return;
    if (v !== u) { $('user-error').textContent = 'Name did not match — nothing was deleted.'; return; }
    try {
      await api('users', { method: 'DELETE', query: { user: u } });
      for (const k of ['session', 'limits', 'limitDefault', 'expanded']) localStorage.removeItem(`lm:${k}:${u}`);
      if (localStorage.getItem('lm:user') === u) localStorage.removeItem('lm:user');
      await showUserScreen();
      $('user-note').textContent = `Deleted ${u}.`;
    } catch (e) {
      $('user-error').textContent = e.message;
    }
  }

  $('copy-admin-link').onclick = () => copyLink(linkFor(TOKEN), 'admin link');

  $('new-user-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const name = $('new-user-name').value.trim();
    if (!name) return;
    try {
      await api('users', { method: 'POST', body: { user: name } });
      $('new-user-name').value = '';
      selectUser(name);
    } catch (e) {
      $('user-error').textContent = e.message;
    }
  });

  async function selectUser(u) {
    await flushAllDrafts();
    for (const g of state.groups) g.el.remove();
    state.groups = [];
    state.focused = null;
    state.user = u;
    state.selDir = '';
    localStorage.setItem('lm:user', u);
    $('user-btn').textContent = u;
    $('user-screen').classList.add('hidden');
    $('app').classList.remove('hidden');
    applyPrefs();

    await refreshFiles();
    const sess = loadSession();
    for (const sg of sess.groups) {
      const g = createGroup();
      g.size = sg.size || 1;
      for (const name of sg.tabs || []) {
        if (state.files.some((f) => f.name === name) && !findDoc(name)) await loadDocInto(g, name);
      }
      if (!g.tabs.length) { removeGroupEl(g); continue; }
      g.active = g.tabs.find((t) => t.name === sg.active) || g.tabs[0];
    }
    if (!state.groups.length) createGroup();
    layoutGroups();
    const focus = state.groups[sess.focused] || state.groups[0];
    for (const g of state.groups) {
      if (!g.tabs.length) activate(g, null, { focus: false });
      else activate(g, g.active, { focus: false });
    }
    focusGroup(focus);
  }

  $('user-btn').onclick = async () => {
    await flushAllDrafts();
    localStorage.removeItem('lm:user');
    state.user = null;
    showUserScreen();
  };

  // ---------- explorer ----------
  async function refreshFiles() {
    try {
      const { files, folders, dir, relDir } = await api('files', { query: { user: state.user } });
      state.files = files;
      state.folders = folders || [];
      state.dir = { abs: dir, rel: relDir };
      if (state.selDir && !state.folders.includes(state.selDir)) state.selDir = '';
    } catch (e) {
      setStatus(e.message, 'error');
    }
    renderFileList();
  }

  // open folders, per user
  const expandedKey = () => 'lm:expanded:' + state.user;
  function getExpanded() {
    try { return new Set(JSON.parse(localStorage.getItem(expandedKey())) || []); } catch { return new Set(); }
  }
  function setExpanded(set) { localStorage.setItem(expandedKey(), JSON.stringify([...set])); }
  function expandTo(dir) {
    const set = getExpanded();
    for (let d = dir; d; d = dirOf(d)) set.add(d);
    setExpanded(set);
  }

  // Inline name box in the explorer (VS Code style), used for new files and new folders.
  // { kind: 'doc', doc } names an untitled tab; { kind: 'folder', dir } makes a folder in dir.
  let inline = null;
  let renderingList = false;

  function startInline(spec, value) {
    finishInline(false);
    const input = document.createElement('input');
    input.className = 'file-rename';
    input.spellcheck = false;
    input.value = value;
    inline = { ...spec, input };
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finishInline(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finishInline(false); }
    };
    input.onblur = () => { if (!renderingList && inline && inline.input === input) finishInline(true); };
    input.onclick = (e) => e.stopPropagation();
    if (!prefs.explorer) toggle('explorer');
    expandTo(spec.kind === 'doc' ? dirOf(spec.doc.name) : spec.dir);
    renderFileList();
    input.focus();
    // like VS Code: select the name, not the extension
    const dot = value.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : value.length);
  }

  async function finishInline(commit) {
    const it = inline;
    if (!it) return;
    inline = null;
    const value = it.input.value.trim();
    renderFileList();
    if (it.kind === 'doc') {
      const doc = it.doc;
      const g = groupOf(doc);
      if (g) { g.ed.focus(); }
      if (!commit || !value || !g) return; // stays an untitled tab
      const target = joinPath(dirOf(doc.name), normalizeName(value));
      if (target === doc.name) return;
      if (nameTaken(target)) {
        setStatus(`"${target}" already exists`, 'error');
        return startInline(it, value);
      }
      await saveDocAs(doc, target);
    } else if (commit && value) {
      const target = joinPath(it.dir, value);
      try {
        if (nameTaken(target)) throw new Error(`"${target}" already exists`);
        await api('folder', { method: 'POST', body: { user: state.user, name: target } });
        state.selDir = target;
        expandTo(target);
        await refreshFiles();
      } catch (e) {
        setStatus(e.message, 'error');
      }
      if (state.focused) state.focused.ed.focus();
    } else if (state.focused) {
      state.focused.ed.focus();
    }
  }

  // New file: an untitled tab, with its name ready to edit in the explorer.
  // Leaving the name as is keeps it untitled (autosaved as a draft until you save it).
  function newFile(dir = state.selDir, g = state.focused) {
    const doc = newTab(g, dir);
    startInline({ kind: 'doc', doc }, baseOf(doc.name));
  }

  function newFolder(dir = state.selDir) {
    startInline({ kind: 'folder', dir }, '');
  }

  function renderFileList() {
    const ul = $('file-list');
    renderingList = true;
    ul.innerHTML = '';
    const cur = focusedDoc();
    const expanded = getExpanded();

    // everything to show: files on disk, open untitled tabs, folders
    const files = state.files.slice();
    for (const d of allDocs()) {
      if (!files.some((f) => f.name === d.name)) files.push({ name: d.name, saved: false, draft: false, mtime: 0 });
    }
    const folders = new Set(state.folders);
    for (const f of files) for (let d = dirOf(f.name); d; d = dirOf(d)) folders.add(d);
    const kids = (dir) => ({
      folders: [...folders].filter((d) => dirOf(d) === dir).sort((a, b) => a.localeCompare(b)),
      files: files.filter((f) => dirOf(f.name) === dir).sort((a, b) => baseOf(a.name).localeCompare(baseOf(b.name))),
    });

    const row = (depth, cls) => {
      const li = document.createElement('li');
      li.className = 'file-item ' + cls;
      li.style.paddingLeft = (8 + depth * 12) + 'px';
      const tw = document.createElement('span');
      tw.className = 'twisty';
      li.appendChild(tw);
      return li;
    };
    const label = (text, title) => {
      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = text;
      if (title) name.title = title;
      return name;
    };

    const renderDir = (dir, depth) => {
      if (inline && inline.kind === 'folder' && inline.dir === dir) {
        const li = row(depth, 'folder');
        li.firstChild.textContent = '▸';
        li.appendChild(inline.input);
        ul.appendChild(li);
      }
      const k = kids(dir);
      for (const d of k.folders) {
        const open = expanded.has(d);
        const li = row(depth, 'folder' + (state.selDir === d ? ' selected' : ''));
        li.firstChild.textContent = open ? '▾' : '▸';
        li.appendChild(label(baseOf(d), d));
        li.onclick = () => {
          const set = getExpanded();
          if (set.has(d)) set.delete(d); else set.add(d);
          setExpanded(set);
          state.selDir = d;
          renderFileList();
        };
        li.oncontextmenu = (e) => {
          e.preventDefault();
          state.selDir = d;
          renderFileList();
          showMenu(e.clientX, e.clientY, [
            { label: 'New File', action: () => newFile(d) },
            { label: 'New Folder', action: () => newFolder(d) },
            '-',
            { label: 'Rename…', action: () => renameFolder(d) },
            ...copyPathItems(d),
            '-',
            { label: 'Delete', action: () => deleteFolder(d) },
          ]);
        };
        wireFolderDrop(li, d);
        ul.appendChild(li);
        if (open) renderDir(d, depth + 1);
      }
      for (const f of k.files) {
        const doc = findDoc(f.name);
        const untitled = doc ? doc.untitled : !f.saved;
        const li = row(depth, (cur && f.name === cur.name ? ' active' : '') + (doc ? ' open' : '') + (untitled ? ' untitled' : ''));
        if (inline && inline.kind === 'doc' && inline.doc.name === f.name) {
          li.appendChild(inline.input);
          ul.appendChild(li);
          continue;
        }
        li.appendChild(label(baseOf(f.name),
          f.saved ? f.name + ' — saved ' + new Date(f.mtime).toLocaleString() : f.name + ' — never saved (autosaved draft only)'));
        if (f.draft) {
          const dot = document.createElement('span');
          dot.className = 'bubble';
          dot.title = 'Has unsaved autosaved changes';
          li.appendChild(dot);
        }
        li.draggable = true;
        li.ondragstart = (e) => {
          drag = { kind: 'file', name: f.name };
          e.dataTransfer.setData(FILE_MIME, f.name);
          e.dataTransfer.effectAllowed = 'copyMove';
        };
        li.ondragend = endDrag;
        li.onclick = () => { state.selDir = dirOf(f.name); openFile(f.name); };
        li.oncontextmenu = (e) => {
          e.preventDefault();
          showMenu(e.clientX, e.clientY, [
            { label: 'Open', action: () => openFile(f.name) },
            { label: 'Open in Split Below', action: () => openFile(f.name, { group: splitGroup(state.focused, 'below') }) },
            { label: 'Rename…', action: () => renameFile(f.name) },
            '-',
            ...copyPathItems(f.name),
            '-',
            { label: 'Delete', action: () => deleteFile(f.name) },
          ]);
        };
        ul.appendChild(li);
      }
    };
    renderDir('', 0);
    if (!ul.children.length) ul.innerHTML = '<li class="muted">No files yet. Double-click here to make one.</li>';
    renderingList = false;
    if (inline && document.activeElement !== inline.input && inline.input.isConnected) inline.input.focus();
  }

  // Drop an explorer file (or a tab) onto a folder to move it there.
  function draggedName() {
    if (!drag) return null;
    return drag.kind === 'file' ? drag.name : drag.doc.name;
  }
  function wireFolderDrop(el, dir) {
    el.ondragover = (e) => {
      const n = draggedName();
      if (n === null || dirOf(n) === dir) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      el.classList.add('drop-into');
    };
    el.ondragleave = () => el.classList.remove('drop-into');
    el.ondrop = (e) => {
      const n = draggedName();
      if (n === null) return;
      e.preventDefault();
      e.stopPropagation();
      endDrag();
      el.classList.remove('drop-into');
      moveToFolder(n, dir);
    };
  }

  async function moveToFolder(name, dir) {
    const target = joinPath(dir, baseOf(name));
    if (target === name) return;
    if (nameTaken(target)) return setStatus(`"${target}" already exists`, 'error');
    const doc = findDoc(name);
    if (doc) await flushDraft(doc);
    try {
      await api('rename', { method: 'POST', body: { user: state.user, name, to: target } });
      moveLimit(name, target);
      if (doc) doc.name = target;
      expandTo(dir);
      await refreshFiles();
      if (doc) renderGroup(groupOf(doc));
      updateTitle();
      persistSession();
      setStatus(`Moved to ${dir || 'top level'}`);
    } catch (e) {
      setStatus(e.message, 'error');
    }
  }

  async function renameFolder(dir) {
    const v = await askName({ title: 'Rename folder', value: baseOf(dir), ok: 'Rename', raw: true });
    if (!v || v === baseOf(dir)) return;
    const target = joinPath(dirOf(dir), v);
    if (nameTaken(target)) return setStatus(`"${target}" already exists`, 'error');
    const docs = allDocs().filter((d) => inDir(d.name, dir));
    await Promise.all(docs.map(flushDraft));
    try {
      await api('rename', { method: 'POST', body: { user: state.user, name: dir, to: target } });
      const moved = (n) => target + n.slice(dir.length);
      for (const d of docs) { moveLimit(d.name, moved(d.name)); d.name = moved(d.name); }
      const set = getExpanded();
      setExpanded(new Set([...set].map((d) => (inDir(d, dir) ? moved(d) : d))));
      if (inDir(state.selDir, dir)) state.selDir = moved(state.selDir);
      await refreshFiles();
      state.groups.forEach(renderGroup);
      updateTitle();
      persistSession();
    } catch (e) {
      setStatus(e.message, 'error');
    }
  }

  async function deleteFolder(dir) {
    const n = state.files.filter((f) => inDir(f.name, dir)).length;
    if (!confirm(`Delete folder "${dir}"` + (n ? ` and the ${n} file${n === 1 ? '' : 's'} in it` : '') +
      ' permanently (including autosaved drafts)?')) return;
    try {
      await api('folder', { method: 'DELETE', query: { user: state.user, name: dir } });
      for (const doc of allDocs().filter((d) => inDir(d.name, dir))) dropDoc(doc);
      if (inDir(state.selDir, dir)) state.selDir = dirOf(dir);
      await refreshFiles();
      persistSession();
    } catch (e) {
      setStatus(e.message, 'error');
    }
  }

  // empty space in the explorer: click selects the top level, double-click makes a new file, dropping moves a file to the top level
  {
    const ul = $('file-list');
    const empty = (e) => !e.target.closest('.file-item');
    ul.addEventListener('click', (e) => { if (empty(e) && state.selDir) { state.selDir = ''; renderFileList(); } });
    ul.addEventListener('dblclick', (e) => { if (empty(e)) { state.selDir = ''; newFile(''); } });
    ul.addEventListener('dragover', (e) => {
      const n = draggedName();
      if (n === null || !empty(e) || !dirOf(n)) return;
      e.preventDefault();
      ul.classList.add('drop-root');
    });
    ul.addEventListener('dragleave', (e) => { if (!ul.contains(e.relatedTarget) || !empty(e)) ul.classList.remove('drop-root'); });
    ul.addEventListener('drop', (e) => {
      ul.classList.remove('drop-root');
      const n = draggedName();
      if (n === null || !empty(e)) return;
      e.preventDefault();
      endDrag();
      moveToFolder(n, '');
    });
  }

  // ---------- editor groups ----------
  function createGroup(index = state.groups.length) {
    const el = $('group-tpl').content.firstElementChild.cloneNode(true);
    const q = (sel) => el.querySelector(sel);
    const g = {
      el, tabs: [], active: null, size: 1, tex: { src: null, issues: [] },
      tabsEl: q('.tabs'), body: q('.group-body'), ed: q('.editor'), gutter: q('.gutter'),
      gutterInner: q('.gutter-inner'), mirror: q('.mirror'), editorPane: q('.editor-pane'),
      previewPane: q('.preview-pane'), preview: q('.markdown-rendered'), divider: q('.divider'),
      overlay: q('.drop-overlay'), foot: q('.group-foot'), curLine: -1,
      mcLayer: q('.mc-layer'), mc: null,
    };
    state.groups.splice(index, 0, g);
    wireGroup(g);
    applyGroupPrefs(g);
    return g;
  }

  function removeGroupEl(g) {
    const i = state.groups.indexOf(g);
    if (i >= 0) state.groups.splice(i, 1);
    g.el.remove();
    if (state.focused === g) state.focused = null;
  }

  // Re-insert group elements in order, with resize sashes between them.
  function layoutGroups() {
    const box = $('groups');
    box.replaceChildren();
    state.groups.forEach((g, i) => {
      if (i > 0) box.appendChild(makeSash(state.groups[i - 1], g));
      g.el.style.flex = `${g.size} 1 0`;
      box.appendChild(g.el);
      g.el.querySelector('.g-close').classList.toggle('hidden', state.groups.length < 2);
    });
    box.classList.toggle('multi', state.groups.length > 1);
    state.groups.forEach(scheduleGutter);
  }

  function makeSash(a, b) {
    const sash = document.createElement('div');
    sash.className = 'group-sash';
    sash.title = 'Drag to resize';
    sash.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const ra = a.el.getBoundingClientRect(), rb = b.el.getBoundingClientRect();
      const total = ra.height + rb.height, sizes = a.size + b.size, top = ra.top;
      document.body.classList.add('resizing-v');
      const move = (ev) => {
        const frac = Math.min(0.9, Math.max(0.1, (ev.clientY - top) / total));
        a.size = sizes * frac;
        b.size = sizes * (1 - frac);
        a.el.style.flex = `${a.size} 1 0`;
        b.el.style.flex = `${b.size} 1 0`;
      };
      const up = () => {
        document.body.classList.remove('resizing-v');
        removeEventListener('mousemove', move);
        removeEventListener('mouseup', up);
        persistSession();
      };
      addEventListener('mousemove', move);
      addEventListener('mouseup', up);
    });
    sash.addEventListener('dblclick', () => { a.size = b.size = (a.size + b.size) / 2; layoutGroups(); persistSession(); });
    return sash;
  }

  // New empty group above/below `g`.
  function splitGroup(g, where) {
    const i = state.groups.indexOf(g);
    const half = g.size / 2;
    g.size = half;
    const ng = createGroup(where === 'above' ? i : i + 1);
    ng.size = half;
    layoutGroups();
    return ng;
  }

  function focusGroup(g) {
    if (!g) return;
    if (state.focused !== g) {
      state.focused = g;
      state.groups.forEach((x) => x.el.classList.toggle('focused', x === g));
      renderFileList();
      renderIssuesPanel();
      updateStateLabel();
      updateCursor(g);
      updateTitle();
      persistSession();
    }
  }

  function closeGroup(g) {
    if (state.groups.length < 2) return;
    const i = state.groups.indexOf(g);
    const target = state.groups[i - 1] || state.groups[i + 1];
    for (const d of g.tabs.slice()) moveDoc(d, target, target.tabs.length, { render: false });
    target.size += g.size;
    removeGroupEl(g);
    layoutGroups();
    renderGroup(target);
    focusGroup(target);
    persistSession();
  }

  // ---------- docs & tabs ----------
  function makeDoc(name, saved, draft) {
    return {
      name, untitled: saved === null, saved: saved ?? '', content: draft ?? saved ?? '',
      draftTimer: null, draftPending: false, scroll: 0, sel: [0, 0],
    };
  }

  function newTab(g = state.focused, dir = '') {
    let n = 1;
    while (nameTaken(joinPath(dir, `untitled-${n}.md`))) n++;
    const doc = makeDoc(joinPath(dir, `untitled-${n}.md`), null, null);
    g.tabs.push(doc);
    activate(g, doc);
    return doc;
  }

  async function loadDocInto(g, name) {
    const data = await api('file', { query: { user: state.user, name } });
    let doc = findDoc(name);
    if (!doc) { doc = makeDoc(name, data.saved, data.draft); g.tabs.push(doc); }
    return doc;
  }

  // Open a file; if it's already open somewhere, move it into the requested group (or just show it).
  async function openFile(name, { group } = {}) {
    let doc = findDoc(name);
    if (doc) {
      if (group && groupOf(doc) !== group) moveDoc(doc, group, group.tabs.length);
      else activate(groupOf(doc), doc);
      return;
    }
    const g = group || state.focused;
    try {
      doc = await loadDocInto(g, name);
    } catch (e) {
      setStatus(`Could not open ${name}: ${e.message}`, 'error');
      if (group && !group.tabs.length) dropEmptyGroup(group);
      return;
    }
    activate(groupOf(doc), doc);
  }

  function saveViewState(g) {
    if (g.active) { g.active.scroll = g.ed.scrollTop; g.active.sel = [g.ed.selectionStart, g.ed.selectionEnd]; }
  }

  function activate(g, doc, { focus = true } = {}) {
    if (!g) return;
    if (g.active !== doc) saveViewState(g);
    g.active = doc;
    g.ed.value = doc ? doc.content : '';
    renderGroup(g);
    if (doc) {
      g.ed.setSelectionRange(doc.sel[0], doc.sel[1]);
      g.ed.scrollTop = doc.scroll;
    }
    scheduleGutter(g);
    if (focus) { focusGroup(g); g.ed.focus(); }
    renderFileList();
    updateTitle();
    persistSession();
  }

  // Move a doc into group `to` at tab index `idx` (used by drag & drop and split).
  function moveDoc(doc, to, idx, { render = true } = {}) {
    const from = groupOf(doc);
    if (from === to) {
      const cur = to.tabs.indexOf(doc);
      to.tabs.splice(cur, 1);
      to.tabs.splice(cur < idx ? idx - 1 : idx, 0, doc);
      renderTabs(to);
      persistSession();
      return;
    }
    if (from) {
      saveViewState(from);
      const i = from.tabs.indexOf(doc);
      from.tabs.splice(i, 1);
      if (from.active === doc) from.active = from.tabs[i] || from.tabs[i - 1] || null;
    }
    to.tabs.splice(Math.min(idx, to.tabs.length), 0, doc);
    if (!render) return;
    if (from) {
      if (!from.tabs.length) dropEmptyGroup(from);
      else activate(from, from.active, { focus: false });
    }
    activate(to, doc);
  }

  // A group that lost its last tab disappears. The only group stays, showing an empty state.
  function dropEmptyGroup(g) {
    if (state.groups.length > 1) {
      const i = state.groups.indexOf(g);
      const neighbour = state.groups[i - 1] || state.groups[i + 1];
      neighbour.size += g.size;
      removeGroupEl(g);
      layoutGroups();
      if (!state.focused) focusGroup(neighbour);
    } else {
      activate(g, null, { focus: false });
    }
  }

  function splitDown(g = state.focused, doc = g.active, where = 'below') {
    if (doc) dropSplit({ kind: 'tab', doc }, g, where);
  }

  function cycleTab(dir, g = state.focused) {
    if (!g || g.tabs.length < 2) return;
    const i = g.tabs.indexOf(g.active);
    activate(g, g.tabs[(i + dir + g.tabs.length) % g.tabs.length]);
  }

  async function closeTab(doc) {
    const g = groupOf(doc);
    if (!g) return;
    if (isDirty(doc)) {
      if (doc.untitled) {
        if (!confirm(`"${displayName(doc)}" has never been saved.\n\nClose and discard it?`)) return;
        await discardDraft(doc);
      } else {
        if (!confirm(`"${doc.name}" has unsaved changes.\n\nClose anyway? The autosaved draft is kept and restored next time you open it.`)) return;
        await flushDraft(doc);
      }
    } else {
      await flushDraft(doc);
    }
    const idx = g.tabs.indexOf(doc);
    if (idx < 0) return;
    g.tabs.splice(idx, 1);
    if (!g.tabs.length) { g.active = null; dropEmptyGroup(g); renderFileList(); persistSession(); return; }
    if (g.active === doc) { g.active = null; activate(g, g.tabs[idx] || g.tabs[idx - 1]); }
    else { renderTabs(g); persistSession(); }
    renderFileList();
  }

  async function closeMany(docs) {
    for (const d of docs) await closeTab(d);
  }

  async function renameFile(oldName) {
    const doc = findDoc(oldName);
    const to = await askName({ title: 'Rename to', value: oldName, ok: 'Rename' });
    if (!to || to === oldName) return;
    if (nameTaken(to)) return setStatus(`"${to}" already exists`, 'error');
    if (doc) await flushDraft(doc);
    try {
      await api('rename', { method: 'POST', body: { user: state.user, name: oldName, to } });
      moveLimit(oldName, to);
      if (doc) doc.name = to;
      await refreshFiles();
      if (doc) renderGroup(groupOf(doc));
      updateTitle();
      persistSession();
    } catch (e) {
      setStatus(e.message, 'error');
    }
  }

  async function deleteFile(name) {
    if (!confirm(`Delete "${name}" permanently (including any autosaved draft)?`)) return;
    try {
      const doc = findDoc(name);
      if (doc) { clearTimeout(doc.draftTimer); doc.draftPending = false; }
      await api('file', { method: 'DELETE', query: { user: state.user, name } });
      if (doc) dropDoc(doc);
      await refreshFiles();
      persistSession();
    } catch (e) {
      setStatus(e.message, 'error');
    }
  }

  // Close a doc's tab without asking (its file is gone).
  function dropDoc(doc) {
    clearTimeout(doc.draftTimer);
    doc.draftPending = false;
    const g = groupOf(doc);
    if (!g) return;
    const idx = g.tabs.indexOf(doc);
    g.tabs.splice(idx, 1);
    if (!g.tabs.length) { g.active = null; dropEmptyGroup(g); }
    else if (g.active === doc) { g.active = null; activate(g, g.tabs[idx] || g.tabs[idx - 1]); }
    else renderTabs(g);
  }

  // ---------- drag & drop (tabs and explorer files) ----------
  let drag = null; // { kind: 'tab', doc } | { kind: 'file', name }

  function endDrag() {
    drag = null;
    document.querySelectorAll('.drop-before,.drop-after,.drop-end,.drop-into,.drop-root')
      .forEach((n) => n.classList.remove('drop-before', 'drop-after', 'drop-end', 'drop-into', 'drop-root'));
    state.groups.forEach((g) => g.overlay.classList.add('hidden'));
  }

  // Put the dragged thing `d` into group `g` at tab index `idx`.
  function dropInto(d, g, idx) {
    const doc = d.kind === 'tab' ? d.doc : findDoc(d.name);
    if (doc) moveDoc(doc, g, idx);
    else openFile(d.name, { group: g });
  }

  // Move `d` into a new group above/below `g`. A group never splits off its only tab
  // without something left behind, so it gets a fresh untitled tab first.
  function dropSplit(d, g, where) {
    if (d.kind === 'tab' && groupOf(d.doc) === g && g.tabs.length < 2) newTab(g);
    dropInto(d, splitGroup(g, where), 0);
  }

  // Drop zones over an editor body: top or bottom third splits, the middle moves into the group.
  function dropZone(g, e) {
    const r = g.body.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    const zone = y < 0.33 ? 'above' : y > 0.67 ? 'below' : 'center';
    if (zone === 'center' && drag && drag.kind === 'tab' && groupOf(drag.doc) === g) return null;
    return zone;
  }

  function showOverlay(g, zone) {
    const o = g.overlay;
    if (!zone) { o.classList.add('hidden'); return; }
    o.classList.remove('hidden');
    o.style.top = zone === 'below' ? '50%' : '0';
    o.style.height = zone === 'center' ? '100%' : '50%';
  }

  function wireDrop(g) {
    // editor body
    g.body.addEventListener('dragover', (e) => {
      if (!drag) return; // let normal text drags into the textarea work
      const zone = dropZone(g, e);
      showOverlay(g, zone);
      if (zone) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }
    });
    g.body.addEventListener('dragleave', (e) => {
      if (!g.body.contains(e.relatedTarget)) showOverlay(g, null);
    });
    g.body.addEventListener('drop', (e) => {
      if (!drag) return;
      e.preventDefault();
      const zone = dropZone(g, e);
      const d = drag;
      endDrag();
      if (zone === 'center') dropInto(d, g, g.tabs.length);
      else if (zone) dropSplit(d, g, zone);
    });

    // empty part of the tab bar: append
    g.tabsEl.parentElement.addEventListener('dragover', (e) => {
      if (!drag || e.target.closest('.tab')) return;
      e.preventDefault();
      g.tabsEl.classList.add('drop-end');
    });
    g.tabsEl.parentElement.addEventListener('dragleave', (e) => {
      if (!g.tabsEl.parentElement.contains(e.relatedTarget)) g.tabsEl.classList.remove('drop-end');
    });
    g.tabsEl.parentElement.addEventListener('drop', (e) => {
      if (!drag || e.target.closest('.tab')) return;
      e.preventDefault();
      const d = drag;
      endDrag();
      dropInto(d, g, g.tabs.length);
    });
  }

  // ---------- rendering ----------
  function renderTabs(g) {
    const bar = g.tabsEl;
    bar.innerHTML = '';
    g.el.querySelector('.g-save').classList.toggle('idle', !(g.active && isDirty(g.active)));
    for (const t of g.tabs) {
      const el = document.createElement('div');
      el.className = 'tab' + (t === g.active ? ' active' : '') + (isDirty(t) ? ' dirty' : '') + (t.untitled ? ' untitled' : '');
      el.title = t.untitled ? displayName(t) + ' — not saved yet' : t.name + (isDirty(t) ? ' (unsaved changes)' : '');
      el.draggable = true;
      const label = document.createElement('span');
      label.className = 'tab-label';
      label.textContent = displayName(t);
      const x = document.createElement('button');
      x.className = 'tab-close';
      x.title = 'Close (Alt+W)';
      x.draggable = false;
      x.onclick = (e) => { e.stopPropagation(); closeTab(t); };
      el.append(label, x);

      // activate on click (not mousedown): re-rendering on mousedown would destroy the
      // element before the browser can start dragging it
      el.onclick = () => activate(g, t);
      el.ondblclick = (e) => { if (e.target !== x) renameFile(t.name); };
      el.onauxclick = (e) => { if (e.button === 1) { e.preventDefault(); closeTab(t); } };
      el.onmousedown = (e) => { if (e.button === 1) e.preventDefault(); }; // no autoscroll on middle-click
      el.oncontextmenu = (e) => {
        e.preventDefault();
        const others = g.tabs.filter((o) => o !== t);
        const idx = g.tabs.indexOf(t);
        const otherGroups = state.groups.filter((o) => o !== g);
        showMenu(e.clientX, e.clientY, [
          { label: 'Close', hint: 'Alt+W', action: () => closeTab(t) },
          { label: 'Close Others', disabled: !others.length, action: () => closeMany(others) },
          { label: 'Close to the Right', disabled: idx === g.tabs.length - 1, action: () => closeMany(g.tabs.slice(idx + 1)) },
          { label: 'Close Saved', action: () => closeMany(g.tabs.filter((o) => !isDirty(o))) },
          { label: 'Close All', action: () => closeMany(g.tabs.slice()) },
          '-',
          { label: 'Split Down', hint: 'Alt+S', action: () => splitDown(g, t, 'below') },
          { label: 'Split Up', action: () => splitDown(g, t, 'above') },
          ...otherGroups.map((o) => ({
            label: `Move to Editor ${state.groups.indexOf(o) + 1}` + (o.active ? ` (${displayName(o.active)})` : ''),
            action: () => moveDoc(t, o, o.tabs.length),
          })),
          '-',
          { label: 'Save', hint: 'Ctrl+S', action: () => { activate(g, t); save(); } },
          { label: 'Save As…', hint: 'Ctrl+Shift+S', action: () => { activate(g, t); save(true); } },
          { label: 'Rename…', action: () => renameFile(t.name) },
          ...(t.untitled ? [] : ['-', ...copyPathItems(t.name)]),
        ]);
      };

      el.ondragstart = (e) => {
        drag = { kind: 'tab', doc: t };
        e.dataTransfer.setData(TAB_MIME, t.name);
        e.dataTransfer.effectAllowed = 'move';
      };
      el.ondragend = endDrag;
      el.ondragover = (e) => {
        if (!drag || (drag.kind === 'tab' && drag.doc === t)) return;
        e.preventDefault();
        e.stopPropagation();
        const r = el.getBoundingClientRect();
        const after = e.clientX > r.left + r.width / 2;
        el.classList.toggle('drop-after', after);
        el.classList.toggle('drop-before', !after);
      };
      el.ondragleave = () => el.classList.remove('drop-before', 'drop-after');
      el.ondrop = (e) => {
        if (!drag) return;
        e.preventDefault();
        e.stopPropagation();
        const after = el.classList.contains('drop-after');
        const d = drag;
        endDrag();
        dropInto(d, g, g.tabs.indexOf(t) + (after ? 1 : 0));
      };
      bar.appendChild(el);
    }
    const act = bar.querySelector('.tab.active');
    if (act) act.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function renderGroup(g) {
    if (!g) return;
    const t = g.active;
    g.el.classList.toggle('empty', !t);
    if (t && g.ed.value !== t.content) { g.ed.value = t.content; scheduleGutter(g); }
    renderTabs(g);
    updateCharCount(g);
    updatePreview(g);
    g.el.querySelector('.g-name').textContent = t ? (t.untitled ? displayName(t) : t.name) : '';
    if (g === state.focused) updateStateLabel();
  }

  function updateTitle() {
    const t = focusedDoc();
    document.title = t ? (isDirty(t) ? '● ' : '') + displayName(t) + ' — Live Markdown' : 'Live Markdown';
  }

  // ---------- status bar ----------
  function updateStateLabel() {
    const t = focusedDoc();
    const el = $('sb-state');
    if (!t) { el.textContent = ''; return; }
    if (t.untitled) el.textContent = t.content ? '● Not saved yet (draft autosaved)' : 'Untitled';
    else if (isDirty(t)) el.textContent = t.draftPending ? '● Unsaved · autosaving…' : '● Unsaved · draft autosaved';
    else el.textContent = '✓ Saved';
  }

  // ---------- character limits (in localStorage, per user) ----------
  // Each project (user) has a default limit, set from the status bar. A file can
  // override it with its own limit; 0 means "no limit" for that file.
  const limitsKey = () => 'lm:limits:' + state.user;
  const defaultLimitKey = () => 'lm:limitDefault:' + state.user;
  function getLimits() {
    try { return JSON.parse(localStorage.getItem(limitsKey())) || {}; } catch { return {}; }
  }
  const getDefaultLimit = () => parseInt(localStorage.getItem(defaultLimitKey()), 10) || 0;
  const hasOwnLimit = (name) => Object.prototype.hasOwnProperty.call(getLimits(), name);
  const getLimit = (name) => (hasOwnLimit(name) ? getLimits()[name] : getDefaultLimit());
  const parseLimit = (v) => parseInt(v.replace(/[^0-9]/g, ''), 10) || 0;
  function setLimit(name, n) {
    const all = getLimits();
    if (n === null) delete all[name];
    else all[name] = n;
    localStorage.setItem(limitsKey(), JSON.stringify(all));
  }
  function moveLimit(from, to) {
    const all = getLimits();
    if (!hasOwnLimit(from)) return;
    all[to] = all[from];
    delete all[from];
    localStorage.setItem(limitsKey(), JSON.stringify(all));
  }

  async function editLimit(g) {
    const t = g.active;
    if (!t) return;
    const def = getDefaultLimit();
    const own = hasOwnLimit(t.name) ? getLimits()[t.name] : null;
    const v = await askName({
      title: `Character limit for "${displayName(t)}"`,
      value: own === null ? '' : String(own),
      ok: 'Set',
      hint: 'Leave empty to use the project default (' + (def ? def.toLocaleString() : 'none') +
        '). Enter 0 for no limit on this file. ' +
        'Counted like OpenReview: length after trimming whitespace at both ends.',
      raw: true,
    });
    if (v === null) return;
    setLimit(t.name, v.trim() === '' ? null : parseLimit(v));
    updateCharCount(g);
  }

  async function editDefaultLimit() {
    const def = getDefaultLimit();
    const v = await askName({
      title: `Default character limit for project "${state.user}"`,
      value: def ? String(def) : '',
      ok: 'Set',
      hint: 'Used by every file that has no limit of its own. Leave empty or 0 for none.',
      raw: true,
    });
    if (v === null) return;
    const n = parseLimit(v);
    if (n) localStorage.setItem(defaultLimitKey(), String(n));
    else localStorage.removeItem(defaultLimitKey());
    state.groups.forEach(updateCharCount);
  }

  function updateDefaultLimitBtn() {
    const def = getDefaultLimit();
    $('limit-btn').textContent = 'Limit: ' + (def ? def.toLocaleString() : 'none');
  }

  function updateCharCount(g) {
    updateDefaultLimitBtn();
    const t = g.active;
    const el = g.el.querySelector('.g-chars');
    if (!t) { el.textContent = ''; return; }
    // OpenReview's counter uses value.trim().length
    const chars = t.content.trim().length;
    const words = (t.content.match(/\S+/g) || []).length;
    const limit = getLimit(t.name);
    const pct = (n) => { const p = (n / limit) * 100; return p > 0 && p < 1 ? '<1' : String(Math.floor(p)); };
    el.textContent = limit
      ? `${chars.toLocaleString()} / ${limit.toLocaleString()} chars` + (chars > limit ? ` (${pct(chars - limit)}% over)` : ` (${pct(limit - chars)}% left)`)
      : `${chars.toLocaleString()} chars · ${words.toLocaleString()} words`;
    el.classList.toggle('over', limit > 0 && chars > limit);
    el.title = (limit ? (hasOwnLimit(t.name) ? 'Limit set for this file. ' : 'Using the project default limit. ') : '') +
      'Characters counted like OpenReview (trimmed). Click to set a limit for this file.';
    if (g === state.focused) updateStateLabel();
  }

  function updateCursor(g) {
    if (g !== state.focused) return;
    const ed = g.ed;
    const s = ed.selectionStart, e = ed.selectionEnd;
    const before = ed.value.slice(0, s);
    const line = before.split('\n').length;
    const col = s - before.lastIndexOf('\n');
    const sel = e - s;
    $('sb-pos').textContent = `Ln ${line}, Col ${col}` + (sel ? ` (${sel.toLocaleString()} selected)` : '') +
      (g.mc ? ` · ${g.mc.ranges.length} cursors` : '');
    updateCursorLayer(g);
    if (line - 1 !== g.curLine) {
      const rows = g.gutterInner.children;
      if (rows[g.curLine]) rows[g.curLine].classList.remove('cur');
      g.curLine = line - 1;
      if (rows[g.curLine]) rows[g.curLine].classList.add('cur');
    }
  }

  // ---------- line-number gutter ----------
  function scheduleGutter(g) {
    cancelAnimationFrame(g.gutterFrame);
    g.gutterFrame = requestAnimationFrame(() => updateGutter(g));
  }
  function updateGutter(g) {
    const { ed, mirror, gutterInner } = g;
    const lines = ed.value.split('\n');
    let heights;
    if (prefs.wrap && ed.clientWidth) {
      // measure wrapped line heights with an invisible copy of the textarea
      mirror.style.width = ed.clientWidth + 'px';
      const frag = document.createDocumentFragment();
      for (const l of lines) {
        const d = document.createElement('div');
        d.textContent = l || '​';
        frag.appendChild(d);
      }
      mirror.replaceChildren(frag);
      heights = Array.from(mirror.children, (c) => c.getBoundingClientRect().height);
    }
    let html = '';
    for (let i = 0; i < lines.length; i++) {
      html += heights ? `<div style="height:${heights[i]}px">${i + 1}</div>` : `<div>${i + 1}</div>`;
    }
    gutterInner.innerHTML = html;
    g.gutter.style.width = `calc(${Math.max(3, String(lines.length).length)}ch + 22px)`;
    gutterInner.style.transform = `translateY(${-ed.scrollTop}px)`;
    g.curLine = -1;
    updateCursor(g);
  }

  // ---------- preview ----------
  function updatePreview(g) {
    if (!prefs.preview) return;
    cancelAnimationFrame(g.previewFrame);
    g.previewFrame = requestAnimationFrame(() => {
      renderMarkdown(g.active ? g.active.content : '', g.preview);
    });
  }

  // ---------- OpenReview TeX checks ----------
  TexCheck.onIssues((target, src, issues) => {
    const g = state.groups.find((x) => x.preview === target);
    if (!g) return;
    g.tex = { src, issues: issues || [] };
    const btn = g.el.querySelector('.g-tex');
    const n = g.tex.issues.length;
    btn.classList.toggle('hidden', !n);
    btn.textContent = `⚠ ${n} TeX issue${n === 1 ? '' : 's'}`;
    if (g === state.focused) renderIssuesPanel();
  });

  // the issues panel always shows the focused group
  function renderIssuesPanel() {
    const g = state.focused;
    const issues = g ? g.tex.issues : [];
    const ul = $('problems-list');
    ul.innerHTML = '';
    if (!issues.length) {
      ul.innerHTML = '<li class="muted">No problems. Math will render on OpenReview as written.</li>';
    }
    for (const i of issues) {
      const li = document.createElement('li');
      const loc = document.createElement('span');
      loc.className = 'problem-loc';
      loc.textContent = 'Ln ' + i.line;
      const body = document.createElement('div');
      const code = document.createElement('code');
      code.textContent = i.tex.length > 80 ? i.tex.slice(0, 77) + '…' : i.tex;
      const msg = document.createElement('div');
      msg.className = 'problem-msg';
      msg.textContent = i.msg;
      body.append(code, msg);
      li.append(loc, body);
      li.onclick = () => revealRange(g, i.start, i.end);
      ul.appendChild(li);
    }
    $('problems-apply').disabled = !issues.length;
  }

  // Select [start, end) in the editor and scroll it into view (using the gutter's line positions).
  function revealRange(g, start, end) {
    const ed = g.ed;
    focusGroup(g);
    ed.focus();
    ed.setSelectionRange(start, end);
    const row = g.gutterInner.children[ed.value.slice(0, start).split('\n').length - 1];
    if (!row) return;
    const top = row.offsetTop;
    if (top < ed.scrollTop || top + row.offsetHeight > ed.scrollTop + ed.clientHeight) {
      ed.scrollTop = Math.max(0, top - ed.clientHeight / 3);
    }
  }

  function currentIssues(g) {
    if (!g.active || g.tex.src !== g.active.content) {
      setStatus('Preview is still updating — try again in a moment', 'error');
      return null;
    }
    return g.tex.issues;
  }

  function copyPathItems(name) {
    const copy = async (p) => { if (await copyText(p)) setStatus('Copied ' + p); };
    const d = state.dir;
    return [
      { label: 'Copy Path', disabled: !d, action: () => copy(d.abs + '/' + name) },
      { label: 'Copy Relative Path', disabled: !d, action: () => copy(d.rel + '/' + name) },
    ];
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      // navigator.clipboard needs https; fall back to the old way on plain http
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (state.focused) state.focused.ed.focus();
      return ok;
    }
  }

  function fixInFile(g = state.focused) {
    if (!g || !g.active) return;
    const issues = currentIssues(g);
    if (!issues || !issues.length) return;
    const ed = g.ed;
    // one undoable edit
    const { scrollTop, selectionStart } = ed;
    replaceRange(ed, 0, ed.value.length, TexCheck.safeForOpenReview(g.active.content, issues), selectionStart);
    ed.scrollTop = scrollTop;
    setStatus(`Fixed ${issues.length} math snippet${issues.length === 1 ? '' : 's'}`, 'ok');
  }

  // ---------- layout prefs ----------
  function applyGroupPrefs(g) {
    g.ed.setAttribute('wrap', prefs.wrap ? 'soft' : 'off');
    g.ed.classList.toggle('nowrap', !prefs.wrap);
    g.ed.spellcheck = prefs.spell; // the browser's own spell checker (red squiggles)
    g.previewPane.classList.toggle('hidden', !prefs.preview);
    g.divider.classList.toggle('hidden', !prefs.preview);
    g.editorPane.style.flex = prefs.preview ? `${prefs.split} 1 0` : '1 1 0';
    g.previewPane.style.flex = `${1 - prefs.split} 1 0`;
  }

  function applyPrefs() {
    $('wrap-btn').textContent = 'Wrap: ' + (prefs.wrap ? 'On' : 'Off');
    $('spell-btn').textContent = 'Spell: ' + (prefs.spell ? 'On' : 'Off');
    $('files-panel').classList.toggle('hidden', !prefs.explorer);
    $('preview-toggle').classList.toggle('on', prefs.preview);
    $('files-toggle').classList.toggle('on', prefs.explorer);
    savePrefs();
    for (const g of state.groups) {
      applyGroupPrefs(g);
      updatePreview(g);
      scheduleGutter(g);
    }
  }
  function toggle(key) { prefs[key] = !prefs[key]; applyPrefs(); }

  // ---------- autosave (draft in tmp dir) & save ----------
  function scheduleDraft(doc) {
    clearTimeout(doc.draftTimer);
    doc.draftPending = true;
    doc.draftTimer = setTimeout(() => flushDraft(doc), AUTOSAVE_MS);
  }

  function noteDraftInList(doc, hasDraft) {
    const f = state.files.find((x) => x.name === doc.name);
    if (hasDraft && !f) {
      state.files.push({ name: doc.name, saved: false, draft: true, mtime: 0 });
      state.files.sort((a, b) => a.name.localeCompare(b.name));
    } else if (f) {
      f.draft = hasDraft;
      if (!hasDraft && !f.saved) state.files = state.files.filter((x) => x !== f);
    }
    renderFileList();
  }

  async function flushDraft(doc) {
    clearTimeout(doc.draftTimer);
    if (!doc.draftPending) return;
    doc.draftPending = false;
    const dirty = isDirty(doc);
    try {
      await api('draft', { method: 'POST', body: { user: state.user, name: doc.name, content: dirty ? doc.content : null } });
      noteDraftInList(doc, dirty);
    } catch (e) {
      doc.draftPending = true;
      setStatus('Autosave failed: ' + e.message, 'error');
    }
    if (doc === focusedDoc()) updateStateLabel();
  }

  async function discardDraft(doc) {
    clearTimeout(doc.draftTimer);
    doc.draftPending = false;
    try {
      await api('draft', { method: 'POST', body: { user: state.user, name: doc.name, content: null } });
    } catch (_) { /* ignore */ }
    noteDraftInList(doc, false);
  }

  async function flushAllDrafts() {
    await Promise.all(allDocs().map(flushDraft));
  }

  let saving = false;
  async function save(saveAs = false) {
    const g = state.focused;
    const t = g && g.active;
    if (!t || saving) return;
    const oldName = t.name;
    let target = oldName;

    if (t.untitled || saveAs) {
      const name = await askName({
        title: t.untitled ? `Save "${displayName(t)}" as` : 'Save as',
        value: t.untitled ? joinPath(dirOf(t.name), suggestName(t)) : t.name,
        ok: 'Save',
        hint: `Saved to data/${state.user}/`,
      });
      if (!name) return;
      if (name !== oldName) {
        if (allDocs().some((o) => o !== t && o.name === name)) {
          return setStatus(`"${name}" is open in another tab — close it first`, 'error');
        }
        const existing = state.files.find((f) => f.name === name);
        if (existing && !confirm(`"${name}" already exists. Overwrite it?`)) return;
      }
      target = name;
    }
    await saveDocAs(t, target);
  }

  // Write doc `t` to file `target` (its own name, or a new name for untitled / save as).
  async function saveDocAs(t, target) {
    if (saving) return;
    const oldName = t.name;
    const content = t.content;
    clearTimeout(t.draftTimer);
    t.draftPending = false;
    saving = true;
    try {
      await api('save', { method: 'POST', body: { user: state.user, name: target, content } });
      // the untitled (or save-as source) draft is no longer needed
      if (target !== oldName) await api('draft', { method: 'POST', body: { user: state.user, name: oldName, content: null } }).catch(() => {});
      if (t.untitled) moveLimit(oldName, target);
      t.name = target;
      t.untitled = false;
      t.saved = content;
      if (isDirty(t)) scheduleDraft(t); // edits made while the request was in flight
      setStatus('Saved ' + target, 'ok');
      await refreshFiles();
      renderGroup(groupOf(t));
      updateTitle();
      persistSession();
    } catch (e) {
      setStatus('Save failed: ' + e.message, 'error');
      scheduleDraft(t);
    } finally {
      saving = false;
    }
  }

  // ---------- editing helpers ----------
  // Replace a range via execCommand so the browser's undo stack keeps working.
  function replaceRange(ed, start, end, text, selStart, selEnd) {
    ed.focus();
    ed.setSelectionRange(start, end);
    const ok = text === '' ? (start === end || document.execCommand('delete')) : document.execCommand('insertText', false, text);
    if (!ok) {
      ed.setRangeText(text, start, end, 'end');
      ed.dispatchEvent(new Event('input'));
    }
    if (selStart != null) ed.setSelectionRange(selStart, selEnd ?? selStart);
  }
  const lineStart = (v, pos) => v.lastIndexOf('\n', pos - 1) + 1;
  const lineEnd = (v, pos) => { const i = v.indexOf('\n', pos); return i < 0 ? v.length : i; };

  // the block of whole lines covered by the selection
  function selectedLines(ed) {
    const v = ed.value, s = ed.selectionStart, e = ed.selectionEnd;
    const ls = lineStart(v, s);
    const le = lineEnd(v, e > s && v[e - 1] === '\n' ? e - 1 : e);
    return { v, s, e, ls, le, block: v.slice(ls, le) };
  }

  function indentLines(ed, outdent) {
    const { s, e, ls, le, block } = selectedLines(ed);
    let first = 0, total = 0;
    const out = block.split('\n').map((l, i) => {
      let d;
      if (outdent) { const m = l.match(/^( {1,2}|\t)/); d = m ? -m[0].length : 0; l = l.slice(-d); }
      else { d = 2; l = '  ' + l; }
      if (i === 0) first = d;
      total += d;
      return l;
    });
    replaceRange(ed, ls, le, out.join('\n'), Math.max(ls, s + first), Math.max(ls, e + total));
  }

  function moveLines(ed, dir) {
    const { v, s, e, ls, le, block } = selectedLines(ed);
    if (dir < 0) {
      if (ls === 0) return;
      const ps = lineStart(v, ls - 1);
      const prev = v.slice(ps, ls - 1);
      replaceRange(ed, ps, le, block + '\n' + prev, s - prev.length - 1, e - prev.length - 1);
    } else {
      if (le >= v.length) return;
      const ne = lineEnd(v, le + 1);
      const next = v.slice(le + 1, ne);
      replaceRange(ed, ls, ne, next + '\n' + block, s + next.length + 1, e + next.length + 1);
    }
  }

  function duplicateLines(ed, dir) {
    const { s, e, ls, le, block } = selectedLines(ed);
    if (dir < 0) replaceRange(ed, ls, ls, block + '\n', s, e);
    else replaceRange(ed, le, le, '\n' + block, s + block.length + 1, e + block.length + 1);
  }

  function toggleWrap(ed, mark) {
    const v = ed.value, s = ed.selectionStart, e = ed.selectionEnd;
    const n = mark.length;
    if (v.slice(s - n, s) === mark && v.slice(e, e + n) === mark) {
      replaceRange(ed, s - n, e + n, v.slice(s, e), s - n, e - n);
    } else {
      replaceRange(ed, s, e, mark + v.slice(s, e) + mark, s + n, e + n);
    }
  }

  // Enter keeps indentation and continues markdown lists / quotes
  function smartEnter(ed, ev) {
    const v = ed.value, s = ed.selectionStart;
    if (s !== ed.selectionEnd) return;
    const ls = lineStart(v, s);
    const line = v.slice(ls, s);
    const m = line.match(/^(\s*)((?:[-*+]\s+\[[ xX]\]|[-*+]|(\d+)([.)])|>)\s+)?/);
    const indent = m[1], marker = m[2] || '';
    if (!indent && !marker) return;
    ev.preventDefault();
    if (marker && line === indent + marker && v.slice(s, lineEnd(v, s)).trim() === '') {
      replaceRange(ed, ls, s, ''); // Enter on an empty list item ends the list
      return;
    }
    let next = marker;
    if (m[3]) next = parseInt(m[3], 10) + 1 + m[4] + ' ';
    else next = marker.replace(/\[[xX]\]/, '[ ]');
    replaceRange(ed, s, s, '\n' + indent + next);
  }

  // ---------- surround & multi-cursor ----------
  // Typing one of these over a selection wraps it instead of replacing it.
  const SURROUND = { '$': '$', '`': '`', '*': '*', '_': '_', '"': '"', '(': ')', '[': ']', '{': '}' };

  // Multi-cursor state per group: g.mc = { ranges: [{ s, e, primary }], applying }.
  // The textarea's own selection shows the primary range; the others are drawn on a
  // transparent layer over the textarea that copies its text layout.

  function exitMulti(g) {
    g.mc = null;
    updateCursorLayer(g);
    updateCursor(g);
  }

  function sortRanges(ranges) {
    ranges.sort((a, b) => a.s - b.s);
    // merge cursors that ended up in the same place
    return ranges.filter((r, i) => i === 0 || r.s !== ranges[i - 1].s || r.e !== ranges[i - 1].e);
  }

  // Native selection = primary range; redraw the others.
  function syncPrimary(g, { scroll = true } = {}) {
    const ed = g.ed;
    g.mc.ranges = sortRanges(g.mc.ranges);
    if (!g.mc.ranges.some((r) => r.primary)) g.mc.ranges[g.mc.ranges.length - 1].primary = true;
    if (g.mc.ranges.length < 2) {
      const only = g.mc.ranges[0];
      exitMulti(g);
      ed.setSelectionRange(only.s, only.e);
      return;
    }
    const p = g.mc.ranges.find((r) => r.primary);
    ed.setSelectionRange(p.s, p.e);
    if (scroll) {
      const line = ed.value.slice(0, p.s).split('\n').length;
      const row = g.gutterInner.children[line - 1];
      if (row && (row.offsetTop < ed.scrollTop || row.offsetTop > ed.scrollTop + ed.clientHeight - 40)) {
        ed.scrollTop = Math.max(0, row.offsetTop - ed.clientHeight / 3);
      }
    }
    updateCursor(g);
  }

  function positionCursorLayer(g) {
    const ed = g.ed, layer = g.mcLayer;
    layer.style.left = ed.offsetLeft + 'px';
    layer.style.top = ed.offsetTop + 'px';
    layer.style.width = ed.clientWidth + 'px';
    layer.style.height = ed.clientHeight + 'px';
    const inner = layer.firstChild;
    if (inner) inner.style.transform = `translate(${-ed.scrollLeft}px, ${-ed.scrollTop}px)`;
  }

  // The end of a selection that moves when you extend it, where editors draw the caret.
  const activeEnd = (ed) => (ed.selectionDirection === 'backward' ? ed.selectionStart : ed.selectionEnd);

  // Browsers hide the caret while text is selected; editors show it at the selection's
  // active end. The layer draws that caret, plus the extra cursors in multi-cursor mode.
  function updateCursorLayer(g) {
    const ed = g.ed;
    const show = g.mc || (g === state.focused && document.activeElement === ed && ed.selectionStart !== ed.selectionEnd);
    if (!show) {
      if (!g.mcLayer.classList.contains('hidden')) { g.mcLayer.replaceChildren(); g.mcLayer.classList.add('hidden'); }
      return;
    }
    renderCursorLayer(g);
  }

  function renderCursorLayer(g) {
    const ed = g.ed, v = ed.value, layer = g.mcLayer;
    // { s, e, hl: draw a highlight (the textarea already shows the primary one), caret position }
    const items = g.mc
      ? g.mc.ranges.map((r) => ({ s: r.s, e: r.e, hl: !r.primary, caret: r.primary ? activeEnd(ed) : r.e }))
      : [{ s: ed.selectionStart, e: ed.selectionEnd, hl: false, caret: activeEnd(ed) }];
    const inner = document.createElement('div');
    inner.className = 'mc-inner' + (prefs.wrap ? '' : ' nowrap');
    inner.style.width = ed.clientWidth + 'px';
    const caret = () => Object.assign(document.createElement('span'), { className: 'mc-caret' });
    let pos = 0;
    for (const it of items) {
      inner.append(v.slice(pos, it.s));
      let mid = v.slice(it.s, it.e);
      if (it.hl && mid) mid = Object.assign(document.createElement('span'), { className: 'mc-sel', textContent: mid });
      if (it.caret === it.s) inner.append(caret(), mid);
      else inner.append(mid, caret());
      pos = it.e;
    }
    // text after the last caret only matters up to the end of its line (for wrapping)
    inner.append(v.slice(pos, g.mc ? v.length : lineEnd(v, pos)) + '\n');
    layer.replaceChildren(inner);
    layer.classList.remove('hidden');
    positionCursorLayer(g);
  }

  // Apply fn to every range as ONE undoable edit. fn(range, value, index) returns
  // { s, e, text, sel: [a, b] }: replace [s, e) with text, then select text[a..b).
  function editRanges(g, fn) {
    const ed = g.ed, v = ed.value;
    const rs = g.mc.ranges.map((r, i) => ({ r, ...fn(r, v, i) }));
    for (let i = 1; i < rs.length; i++) { // keep the edits from overlapping
      if (rs[i].s < rs[i - 1].e) rs[i].s = rs[i - 1].e;
      if (rs[i].e < rs[i].s) rs[i].e = rs[i].s;
    }
    const from = rs[0].s, to = rs[rs.length - 1].e;
    let out = '', pos = from;
    const next = [];
    for (const x of rs) {
      out += v.slice(pos, x.s);
      const base = from + out.length;
      out += x.text;
      next.push({ s: base + x.sel[0], e: base + x.sel[1], primary: x.r.primary });
      pos = x.e;
    }
    g.mc.applying = true;
    replaceRange(ed, from, to, out);
    if (!g.mc) return; // the edit kicked us out of multi-cursor mode
    g.mc.applying = false;
    g.mc.ranges = next;
    syncPrimary(g);
  }

  // Keys while several cursors are active. Returns true if handled.
  function multiKey(g, e) {
    const mod = e.ctrlKey || e.metaKey;
    if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return true;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); exitMulti(g); return true; }
    if (mod || e.altKey) {
      // copy/cut/paste come through their own events; undo and other shortcuts go back to one cursor
      if (mod && !e.altKey && ['c', 'x', 'v', 's'].includes(e.key.toLowerCase())) return false;
      exitMulti(g);
      return false;
    }
    const v = g.ed.value;
    let insert = null;
    if (e.key.length === 1) insert = e.key;
    else if (e.key === 'Enter') insert = '\n';
    else if (e.key === 'Tab' && !e.shiftKey) insert = '  ';
    if (insert !== null) {
      e.preventDefault();
      const close = SURROUND[insert];
      editRanges(g, (r) => (close && r.e > r.s)
        ? { s: r.s, e: r.e, text: insert + v.slice(r.s, r.e) + close, sel: [1, 1 + r.e - r.s] }
        : { s: r.s, e: r.e, text: insert, sel: [insert.length, insert.length] });
      return true;
    }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      const back = e.key === 'Backspace';
      editRanges(g, (r) => {
        if (r.e > r.s) return { s: r.s, e: r.e, text: '', sel: [0, 0] };
        return back
          ? { s: Math.max(0, r.s - 1), e: r.s, text: '', sel: [0, 0] }
          : { s: r.s, e: Math.min(v.length, r.s + 1), text: '', sel: [0, 0] };
      });
      return true;
    }
    if (!e.shiftKey && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
      e.preventDefault();
      g.mc.ranges = g.mc.ranges.map((r) => {
        let p;
        if (e.key === 'ArrowLeft') p = r.e > r.s ? r.s : Math.max(0, r.s - 1);
        else if (e.key === 'ArrowRight') p = r.e > r.s ? r.e : Math.min(v.length, r.e + 1);
        else if (e.key === 'Home') p = lineStart(v, r.s);
        else p = lineEnd(v, r.e);
        return { s: p, e: p, primary: r.primary };
      });
      syncPrimary(g);
      return true;
    }
    exitMulti(g); // Up/Down, Page keys, shift-selection...: back to a single cursor
    return false;
  }

  function multiClipboard(g, e, cut) {
    if (!g.mc) return;
    e.preventDefault();
    const v = g.ed.value;
    e.clipboardData.setData('text/plain', g.mc.ranges.map((r) => v.slice(r.s, r.e)).join('\n'));
    if (cut) editRanges(g, (r) => ({ s: r.s, e: r.e, text: '', sel: [0, 0] }));
  }

  const WORD = /[\p{L}\p{N}_]/u;
  function wordAt(v, pos) {
    let s = pos, e = pos;
    while (s > 0 && WORD.test(v[s - 1])) s--;
    while (e < v.length && WORD.test(v[e])) e++;
    return [s, e];
  }

  // Ctrl+D: first press selects the word at the cursor; later presses add the next match.
  function addNextOccurrence(g) {
    const ed = g.ed, v = ed.value;
    if (!g.mc) {
      const s = ed.selectionStart, e = ed.selectionEnd;
      if (s === e) {
        const [ws, we] = wordAt(v, s);
        if (ws !== we) ed.setSelectionRange(ws, we);
        updateCursor(g);
        return;
      }
      g.mc = { ranges: [{ s, e, primary: true }], applying: false };
    }
    const ranges = g.mc.ranges;
    const prim = ranges.find((r) => r.primary);
    const needle = v.slice(prim.s, prim.e);
    const free = (i) => !ranges.some((r) => i < r.e && i + needle.length > r.s);
    let found = -1;
    for (let i = v.indexOf(needle, prim.e); i !== -1; i = v.indexOf(needle, i + 1)) if (free(i)) { found = i; break; }
    if (found === -1) {
      for (let i = v.indexOf(needle); i !== -1 && i < prim.s; i = v.indexOf(needle, i + 1)) if (free(i)) { found = i; break; }
    }
    if (found === -1) {
      setStatus(`No more occurrences of "${needle.length > 30 ? needle.slice(0, 30) + '…' : needle}"`);
      if (ranges.length < 2) exitMulti(g);
      return;
    }
    prim.primary = false;
    ranges.push({ s: found, e: found + needle.length, primary: true });
    syncPrimary(g);
  }

  // Ctrl+Shift+L: a cursor on every occurrence of the selection (or the word at the cursor).
  function selectAllOccurrences(g) {
    const ed = g.ed, v = ed.value;
    let s = ed.selectionStart, e = ed.selectionEnd;
    if (g.mc) { const p = g.mc.ranges.find((r) => r.primary); s = p.s; e = p.e; }
    if (s === e) [s, e] = wordAt(v, s);
    const needle = v.slice(s, e);
    if (!needle) return;
    const ranges = [];
    for (let i = v.indexOf(needle); i !== -1; i = v.indexOf(needle, i + needle.length)) {
      ranges.push({ s: i, e: i + needle.length, primary: i === s });
    }
    g.mc = { ranges, applying: false };
    syncPrimary(g, { scroll: false });
    setStatus(`${ranges.length} occurrence${ranges.length === 1 ? '' : 's'} selected`);
  }

  // ---------- per-group wiring ----------
  function wireGroup(g) {
    const ed = g.ed;
    const q = (sel) => g.el.querySelector(sel);

    ed.addEventListener('focus', () => focusGroup(g));
    g.el.addEventListener('mousedown', () => focusGroup(g));

    // Shift+wheel anywhere in the group (or plain wheel over the tab bar) switches tabs.
    // Deltas are summed so a trackpad swipe moves one tab per notch, not dozens.
    let wheelSum = 0, wheelAt = 0;
    g.el.addEventListener('wheel', (e) => {
      if (!e.shiftKey && !e.target.closest('.tabbar')) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      const now = performance.now();
      if (now - wheelAt > 200) wheelSum = 0;
      wheelAt = now;
      // browsers turn Shift+wheel into horizontal deltas, so use whichever axis moved
      wheelSum += Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (Math.abs(wheelSum) < 40 && e.deltaMode === 0) return;
      const dir = Math.sign(wheelSum);
      wheelSum = 0;
      focusGroup(g);
      cycleTab(dir, g);
    }, { passive: false });

    ed.addEventListener('input', () => {
      if (g.mc && !g.mc.applying) exitMulti(g);
      const t = g.active;
      if (!t) return;
      const wasDirty = isDirty(t);
      t.content = ed.value;
      if (wasDirty !== isDirty(t)) { renderTabs(g); updateTitle(); }
      scheduleDraft(t);
      updateCharCount(g);
      updatePreview(g);
      scheduleGutter(g);
    });

    ed.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && !e.altKey && k === 'd' && !e.shiftKey) { e.preventDefault(); addNextOccurrence(g); return; }
      if (mod && !e.altKey && k === 'l' && e.shiftKey) { e.preventDefault(); selectAllOccurrences(g); return; }
      if (g.mc && multiKey(g, e)) return;
      if (!mod && !e.altKey && SURROUND[e.key] && ed.selectionStart !== ed.selectionEnd && !e.isComposing) {
        e.preventDefault();
        const st = ed.selectionStart, en = ed.selectionEnd;
        replaceRange(ed, st, en, e.key + ed.value.slice(st, en) + SURROUND[e.key], st + 1, en + 1);
        return;
      }
      if (e.key === 'Tab' && !mod && !e.altKey) {
        e.preventDefault();
        if (e.shiftKey || ed.selectionStart !== ed.selectionEnd) indentLines(ed, e.shiftKey);
        else replaceRange(ed, ed.selectionStart, ed.selectionEnd, '  ');
      } else if (e.key === 'Enter' && !mod && !e.altKey && !e.shiftKey) {
        smartEnter(ed, e);
      } else if (e.altKey && !mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const dir = e.key === 'ArrowUp' ? -1 : 1;
        if (e.shiftKey) duplicateLines(ed, dir); else moveLines(ed, dir);
      } else if (mod && !e.altKey && !e.shiftKey && (e.key === 'b' || e.key === 'i')) {
        e.preventDefault();
        toggleWrap(ed, e.key === 'b' ? '**' : '*');
      }
    });

    ed.addEventListener('keyup', () => updateCursor(g));
    ed.addEventListener('mouseup', () => updateCursor(g));
    new ResizeObserver(() => { scheduleGutter(g); updateCursorLayer(g); }).observe(ed);

    ed.addEventListener('mousedown', () => { if (g.mc) exitMulti(g); });
    ed.addEventListener('blur', () => { if (g.mc) exitMulti(g); else updateCursorLayer(g); });
    ed.addEventListener('compositionstart', () => { if (g.mc) exitMulti(g); });
    ed.addEventListener('copy', (e) => multiClipboard(g, e, false));
    ed.addEventListener('cut', (e) => multiClipboard(g, e, true));
    ed.addEventListener('paste', (e) => {
      if (!g.mc) return;
      e.preventDefault();
      const text = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
      const lines = text.split('\n');
      // like VS Code: one line per cursor when the counts match
      const spread = lines.length === g.mc.ranges.length;
      editRanges(g, (r, v, i) => {
        const t = spread ? lines[i] : text;
        return { s: r.s, e: r.e, text: t, sel: [t.length, t.length] };
      });
    });

    ed.addEventListener('scroll', () => {
      g.gutterInner.style.transform = `translateY(${-ed.scrollTop}px)`;
      if (!g.mcLayer.classList.contains('hidden')) positionCursorLayer(g);
      // proportional scroll sync editor -> preview
      const pv = g.previewPane;
      const max = ed.scrollHeight - ed.clientHeight;
      const ratio = max > 0 ? ed.scrollTop / max : 0;
      pv.scrollTop = ratio * (pv.scrollHeight - pv.clientHeight);
    });

    // editor | preview splitter (shared ratio for all groups)
    g.divider.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const edR = g.editorPane.getBoundingClientRect();
      const pvR = g.previewPane.getBoundingClientRect();
      const left = edR.left, total = pvR.right - edR.left;
      document.body.classList.add('resizing');
      const move = (ev) => {
        prefs.split = Math.min(0.85, Math.max(0.15, (ev.clientX - left) / total));
        state.groups.forEach(applyGroupPrefs);
      };
      const up = () => {
        document.body.classList.remove('resizing');
        removeEventListener('mousemove', move);
        removeEventListener('mouseup', up);
        savePrefs();
      };
      addEventListener('mousemove', move);
      addEventListener('mouseup', up);
    });
    g.divider.addEventListener('dblclick', () => { prefs.split = 0.5; state.groups.forEach(applyGroupPrefs); savePrefs(); });

    q('.g-new').onclick = () => newTab(g, state.selDir);
    q('.group-empty').ondblclick = () => newTab(g, state.selDir);
    q('.g-split').onclick = () => splitDown(g);
    q('.g-save').onclick = () => { focusGroup(g); save(); };
    q('.g-close').onclick = () => closeGroup(g);
    q('.g-chars').onclick = () => editLimit(g);
    q('.g-tex').onclick = () => { focusGroup(g); renderIssuesPanel(); $('problems').classList.remove('hidden'); };
    g.tabsEl.addEventListener('dblclick', (e) => { if (e.target === g.tabsEl) newTab(g, state.selDir); });
    g.tabsEl.parentElement.addEventListener('dblclick', (e) => { if (e.target === g.tabsEl.parentElement || e.target.classList.contains('spacer')) newTab(g, state.selDir); });

    // double-click in the preview: jump to that spot in the editor
    g.previewPane.addEventListener('dblclick', (e) => {
      if (!g.active || !g.preview.contains(e.target)) return;
      const word = (window.getSelection().toString() || '').trim();
      const hit = previewToSource(g.preview, e.clientX, e.clientY, e.target, word);
      if (hit) revealRange(g, Math.min(hit.start, g.ed.value.length), Math.min(hit.end, g.ed.value.length));
    });

    wireDrop(g);
  }

  document.addEventListener('selectionchange', () => {
    const g = state.focused;
    if (g && document.activeElement === g.ed) updateCursor(g);
  });
  document.addEventListener('dragend', endDrag);
  document.addEventListener('drop', () => { drag = null; });

  // ---------- global shortcuts ----------
  document.addEventListener('keydown', (e) => {
    if (!state.user || !$('modal').classList.contains('hidden')) return;
    if (e.key === 'Escape') { hideMenu(); $('help').classList.add('hidden'); $('problems').classList.add('hidden'); }
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && !e.altKey && k === 's') { e.preventDefault(); save(e.shiftKey); return; }
    // PgUp/PgDn switch tabs (Ctrl+ too, where the browser lets us; Shift+ still selects)
    if ((k === 'pageup' || k === 'pagedown') && !e.shiftKey && !e.altKey) {
      e.preventDefault(); cycleTab(k === 'pagedown' ? 1 : -1); return;
    }
    if (!e.altKey || mod) return;
    const g = state.focused;
    const actions = {
      n: () => newFile(),
      w: () => g && g.active && closeTab(g.active),
      s: () => splitDown(),
      b: () => toggle('explorer'),
      p: () => toggle('preview'),
      z: () => toggle('wrap'),
      pagedown: () => cycleTab(1),
      pageup: () => cycleTab(-1),
    };
    if (actions[k] && !e.shiftKey) { e.preventDefault(); actions[k](); }
  });

  $('files-new').onclick = () => newFile();
  $('files-new-folder').onclick = () => newFolder();
  $('files-toggle').onclick = () => toggle('explorer');
  $('preview-toggle').onclick = () => toggle('preview');
  $('wrap-btn').onclick = () => toggle('wrap');
  $('spell-btn').onclick = () => toggle('spell');
  $('limit-btn').onclick = editDefaultLimit;
  $('files-refresh').onclick = refreshFiles;
  $('problems-close').onclick = () => $('problems').classList.add('hidden');
  $('problems-apply').onclick = () => fixInFile();
  window.addEventListener('mathjax-ready', () => state.groups.forEach(updatePreview));
  $('help-btn').onclick = () => $('help').classList.remove('hidden');
  $('help-close').onclick = () => $('help').classList.add('hidden');
  $('help').onmousedown = (e) => { if (e.target === $('help')) $('help').classList.add('hidden'); };

  window.addEventListener('beforeunload', (e) => {
    const pending = allDocs().filter((t) => t.draftPending);
    for (const t of pending) {
      // best effort: fire-and-forget draft writes on unload
      fetch('api/draft', {
        method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user: state.user, name: t.name, content: isDirty(t) ? t.content : null }),
      });
    }
    if (pending.length) { e.preventDefault(); e.returnValue = ''; }
  });

  // ---------- boot ----------
  const remembered = localStorage.getItem('lm:user');
  api('users').then(({ users, admin, me }) => {
    state.admin = admin;
    if (!admin) selectUser(me); // a user link goes straight to its project
    else if (remembered && users.includes(remembered)) selectUser(remembered);
    else showUserScreen();
  }).catch(showUserScreen);
})();
