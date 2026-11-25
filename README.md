# Live Markdown

A password-in-URL markdown editor: editor on the left, live preview on the right, with tabs.

```bash
npm install
npm start            # PORT=32430 HOST=0.0.0.0 by default
```

On first start, the server creates a random password in `config.json` and prints the URL:
`http://<host>:32430/<password>/`. Any other URL shows a blank "Locked." page.
You can also set the password with the `LM_PASSWORD` env var.

- **Users:** each user has a folder at `./data/<username>/`. After the URL password, you pick a user from a list (or add one). There's no per-user auth.
- **New tabs:** ＋, Alt+N, or double-clicking the tab bar opens an `untitled-N` tab right away. It autosaves as a draft. The first Ctrl+S asks for a file name, suggested from the first line.
- **Saving:** edits autosave as drafts in `./tmp/<username>/` (`TMP_DIR` to override). A ● on a tab means it has unsaved changes. **Ctrl/Cmd+S** writes the file to `./data/<username>/` and clears the draft. Ctrl+Shift+S is Save As. Drafts come back when you reopen a file.
- **Preview = OpenReview:** it uses OpenReview's own pipeline: the same library versions (marked 15.0.6, DOMPurify 3.4.17, MathJax 3.2.2), their marked renderer settings, DOMPurify tag allowlist and MathJax config, all copied from `openreview-web`. Quirks carry over on purpose: raw HTML, images and checkboxes show as plain text, `\[…\]` and `\(…\)` aren't treated as math, and markdown runs before MathJax, so `\,` `\{` `\\` lose their backslash.
- **TeX checker:** a ⚠ in the status bar lists math that OpenReview would render differently from what you wrote. Click an entry to jump to it. **Fix in file** rewrites just those snippets.
- **Character count:** counted the same way as OpenReview (`text.trim().length`). Each project (user) has a default limit, set by clicking **Limit** in the status bar. Click a file's count to give that file its own limit (empty = use the project default, 0 = no limit). The count shows the percentage left or over.
- **Split editors:** drag a tab, or a file from the Explorer, onto the top or bottom edge of an editor to open it in a new editor above or below. Each editor has its own tabs, live preview, character count and TeX check. You can also use Alt+S or the split button. Drag onto the middle of an editor or onto its tab bar to move the tab there, and drag within a tab bar to reorder. Drag the line between editors to resize them. The layout is restored when you reload.
- **Editing:** typing `$`, `` ` ``, `*`, `_`, `"`, `(`, `[` or `{` with text selected wraps the selection; press `$` twice for `$$…$$`. **Ctrl+D** selects the word at the cursor, and pressing it again adds the next occurrence as another cursor. **Ctrl+Shift+L** puts a cursor on every occurrence. **Esc** goes back to one cursor.
- **VS Code / Notepad++-style UI:** line numbers, a status bar (cursor position, selection, chars and words, word wrap), a resizable split, right-click menus on tabs (close others, close to the right, save as…) and drag-to-reorder tabs. Click ⌨ in the status bar to see all keyboard shortcuts.
