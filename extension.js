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

let log = { appendLine() {} };

function parentOf(uri) {
  return uri.with({ path: posix.dirname(uri.path) });
}

/** Accept a real Uri, or a plain { scheme, path, ... } object some hosts pass. */
function toUri(value) {
  if (!value) return undefined;
  if (value instanceof vscode.Uri) return value;
  if (typeof value === 'string') return vscode.Uri.parse(value);
  if (typeof value.scheme === 'string' && typeof value.path === 'string') {
    return vscode.Uri.from({
      scheme: value.scheme,
      authority: value.authority || '',
      path: value.path,
      query: value.query || '',
      fragment: value.fragment || '',
    });
  }
  return undefined;
}

async function exists(uri) {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_SUFFIX = '.cp';

/** The `duplicateLine.copySuffix` setting; falls back to the default if empty or invalid. */
function copySuffix(uri) {
  const value = vscode.workspace.getConfiguration('duplicateLine', uri).get('copySuffix', DEFAULT_SUFFIX);
  return typeof value === 'string' && value !== '' && !/[\\/]/.test(value) ? value : DEFAULT_SUFFIX;
}

/**
 * With suffix ".cp": "a.txt" -> "a.cp.txt", then "a.cp.2.txt", ...
 * If the suffix starts with a separator (. _ - or space), the counter reuses it
 * ("_copy" -> "a_copy_2.txt"); otherwise the number is appended ("copy" -> "acopy2.txt").
 * Folders get no extension split.
 */
async function freeName(uri, isFolder) {
  const name = posix.basename(uri.path);
  const ext = isFolder ? '' : posix.extname(name);
  const base = name.slice(0, name.length - ext.length);
  const parent = parentOf(uri);
  const suffix = copySuffix(uri);
  const sep = /^[._\- ]/.test(suffix) ? suffix[0] : '';
  for (let i = 1; i <= 1000; i++) {
    const candidate = `${base}${suffix}${i > 1 ? sep + i : ''}${ext}`;
    if (!(await exists(vscode.Uri.joinPath(parent, candidate)))) return candidate;
  }
  throw new Error('Could not find a free name for the copy.');
}

async function copyTo(source, target) {
  log.appendLine(`copy ${source.toString()} -> ${target.toString()}`);
  await vscode.workspace.fs.copy(source, target, { overwrite: false });
  // Some setups (e.g. code-server on Docker volumes or network mounts) miss file
  // watcher events, so refresh the Explorer explicitly.
  await vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer').then(
    undefined,
    () => undefined
  );
}

async function duplicateResource(isFolder, clicked, allSelected) {
  log.appendLine(
    `duplicate ${isFolder ? 'folder' : 'file'}: clicked=${clicked && clicked.toString()} selected=${Array.isArray(allSelected) ? allSelected.length : typeof allSelected}`
  );

  // Explorer passes (clickedUri, selectedUris); fall back to the active editor's file.
  let uris = (Array.isArray(allSelected) ? allSelected : []).map(toUri).filter(Boolean);
  if (!uris.length && toUri(clicked)) uris = [toUri(clicked)];
  if (!uris.length && !isFolder && vscode.window.activeTextEditor) {
    uris = [vscode.window.activeTextEditor.document.uri];
  }
  if (!uris.length) {
    vscode.window.showWarningMessage(
      `Duplicate ${isFolder ? 'Folder' : 'File'}: no ${isFolder ? 'folder' : 'file'} selected.`
    );
    return;
  }

  // Several items selected: duplicate each one with an automatic name, without asking.
  if (uris.length > 1) {
    for (const uri of uris) {
      const stat = await vscode.workspace.fs.stat(uri);
      const folder = (stat.type & vscode.FileType.Directory) !== 0;
      await copyTo(uri, vscode.Uri.joinPath(parentOf(uri), await freeName(uri, folder)));
    }
    vscode.window.setStatusBarMessage(`Duplicated ${uris.length} items`, 4000);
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
  if (!newName) {
    log.appendLine('cancelled');
    return;
  }

  const target = vscode.Uri.joinPath(parent, newName.trim());
  await copyTo(source, target);
  vscode.window.setStatusBarMessage(`Duplicated to ${posix.basename(target.path)}`, 4000);
  if (!isFolder) await vscode.window.showTextDocument(target, { preview: false });
}

/** Run a command handler; never fail silently. */
function safe(name, fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (err) {
      const msg = (err && err.message) || String(err);
      log.appendLine(`${name} failed: ${(err && err.stack) || msg}`);
      vscode.window.showErrorMessage(`${name} failed: ${msg}`);
    }
  };
}

function register(context, id, handler) {
  try {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  } catch (err) {
    // Happens when another copy of this extension (e.g. an older install) already owns the ID.
    const msg = `Could not register "${id}": ${(err && err.message) || err}. Is another copy of this extension installed?`;
    log.appendLine(msg);
    vscode.window.showErrorMessage(msg);
  }
}

function activate(context) {
  const channel = vscode.window.createOutputChannel('Duplicate Line');
  context.subscriptions.push(channel);
  log = channel;
  log.appendLine('activated');

  register(context, 'duplicateLine.duplicate', safe('Duplicate', duplicate));
  register(context, 'duplicateLine.duplicateFile',
    safe('Duplicate File', (uri, uris) => duplicateResource(false, uri, uris)));
  register(context, 'duplicateLine.duplicateFolder',
    safe('Duplicate Folder', (uri, uris) => duplicateResource(true, uri, uris)));
}

function deactivate() {}

module.exports = { activate, deactivate };
