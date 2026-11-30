const vscode = require('vscode');

/**
 * Duplicate line / selection.
 *  - Empty selection (just a cursor): the whole line is copied below it and the
 *    cursor moves to the copy, keeping its column.
 *  - Non-empty selection: the selected text is inserted right after the
 *    selection and the new copy becomes selected.
 * Works with multiple cursors.
 */
async function duplicate() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return;

  const doc = editor.document;
  const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';

  // One insert per line for cursors, one per non-empty selection.
  const edits = [];          // { offset, text }
  const lineEdits = new Map(); // line number -> edit
  const targets = [];        // how to place each selection after the edit

  for (const sel of editor.selections) {
    if (sel.isEmpty) {
      const line = doc.lineAt(sel.active.line);
      let edit = lineEdits.get(line.lineNumber);
      if (!edit) {
        edit = { offset: doc.offsetAt(line.range.end), text: eol + line.text };
        lineEdits.set(line.lineNumber, edit);
        edits.push(edit);
      }
      // Cursor sits before the insert point; it moves down by exactly the inserted text.
      targets.push({ edit, kind: 'cursor', offset: doc.offsetAt(sel.active) });
    } else {
      const edit = { offset: doc.offsetAt(sel.end), text: doc.getText(sel) };
      edits.push(edit);
      targets.push({ edit, kind: 'selection', reversed: sel.isReversed });
    }
  }

  // Inserted text shifts everything after it; compute the shift before each edit.
  edits.sort((a, b) => a.offset - b.offset);
  let shift = 0;
  for (const e of edits) {
    e.shiftBefore = shift;
    shift += e.text.length;
  }

  const ok = await editor.edit((builder) => {
    for (const e of edits) builder.insert(doc.positionAt(e.offset), e.text);
  });
  if (!ok) return;

  editor.selections = targets.map((t) => {
    const e = t.edit;
    if (t.kind === 'cursor') {
      const pos = doc.positionAt(t.offset + e.shiftBefore + e.text.length);
      return new vscode.Selection(pos, pos);
    }
    const start = doc.positionAt(e.offset + e.shiftBefore);
    const end = doc.positionAt(e.offset + e.shiftBefore + e.text.length);
    return t.reversed ? new vscode.Selection(end, start) : new vscode.Selection(start, end);
  });
  editor.revealRange(editor.selection);
}

// ---------------------------------------------------------------------------
// Explorer: duplicate file / folder
// ---------------------------------------------------------------------------

const posix = require('path').posix;

function parentOf(uri) {
  return uri.with({ path: posix.dirname(uri.path) });
}

async function exists(uri) {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/** "a.txt" -> "a copy.txt", then "a copy 2.txt", ... (folders get no extension split). */
async function freeName(uri, isFolder) {
  const name = posix.basename(uri.path);
  const ext = isFolder ? '' : posix.extname(name);
  const base = name.slice(0, name.length - ext.length);
  const parent = parentOf(uri);
  for (let i = 1; ; i++) {
    const candidate = `${base} copy${i > 1 ? ' ' + i : ''}${ext}`;
    if (!(await exists(vscode.Uri.joinPath(parent, candidate)))) return candidate;
  }
}

async function duplicateResource(isFolder, clicked, allSelected) {
  // Explorer passes (clickedUri, selectedUris); fall back to the active editor's file.
  let uris = allSelected && allSelected.length ? allSelected : clicked ? [clicked] : [];
  if (!uris.length && !isFolder && vscode.window.activeTextEditor) {
    uris = [vscode.window.activeTextEditor.document.uri];
  }
  if (!uris.length) return;

  // Several items selected: duplicate each one with an automatic name, without asking.
  if (uris.length > 1) {
    for (const uri of uris) {
      const stat = await vscode.workspace.fs.stat(uri);
      const folder = (stat.type & vscode.FileType.Directory) !== 0;
      const target = vscode.Uri.joinPath(parentOf(uri), await freeName(uri, folder));
      await vscode.workspace.fs.copy(uri, target, { overwrite: false });
    }
    return;
  }

  const source = uris[0];
  const parent = parentOf(source);
  const suggested = await freeName(source, isFolder);
  const ext = isFolder ? '' : posix.extname(suggested);

  const newName = await vscode.window.showInputBox({
    prompt: `New name for the copy of "${posix.basename(source.path)}"`,
    value: suggested,
    valueSelection: [0, suggested.length - ext.length],
    validateInput: async (value) => {
      const v = value.trim();
      if (!v) return 'Enter a name.';
      if (/[\\/]/.test(v)) return 'The name cannot contain / or \\.';
      if (await exists(vscode.Uri.joinPath(parent, v))) return `"${v}" already exists here.`;
      return undefined;
    },
  });
  if (!newName) return;

  const target = vscode.Uri.joinPath(parent, newName.trim());
  try {
    await vscode.workspace.fs.copy(source, target, { overwrite: false });
  } catch (err) {
    vscode.window.showErrorMessage(`Could not duplicate: ${err.message || err}`);
    return;
  }
  if (!isFolder) await vscode.window.showTextDocument(target, { preview: false });
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('duplicateLine.duplicate', duplicate),
    vscode.commands.registerCommand('duplicateLine.duplicateFile', (uri, uris) =>
      duplicateResource(false, uri, uris)
    ),
    vscode.commands.registerCommand('duplicateLine.duplicateFolder', (uri, uris) =>
      duplicateResource(true, uri, uris)
    )
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
