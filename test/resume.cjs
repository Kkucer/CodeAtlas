// Same disposable workspace and profile, new VS Code process.
const vscode = require('vscode')
const assert = require('node:assert/strict')
exports.run = async function() {
  const { workspace, window, commands } = vscode
  const extension = vscode.extensions.getExtension('codeatlas-local.codeatlas-python')
  await extension.activate()
  await commands.executeCommand('codeAtlas.refresh')
  const data = await commands.executeCommand('codeAtlas.journal')
  const previous = data.history[0]
  assert.ok(previous, 'missing persisted snapshot')
  assert.equal(previous.resume.name, 'History.pop')
  assert.ok(previous.edits.some(e => e.at.name === 'History.pop'))
  assert.ok(previous.variables.some(v => v.text === 'History.pages'))
  assert.match(previous.goals.map(item => item.text).join('\n'), /栈/)
  const result = await commands.executeCommand('codeAtlas.resume')
  const editor = window.activeTextEditor
  assert.equal(result.path, 'stack.py')
  assert.equal(result.line, previous.resume.line + 2)
  assert.equal(result.column, previous.resume.column)
  assert.ok(editor.document.fileName.endsWith('stack.py'))
  assert.equal(editor.document.lineAt(editor.selection.active).text.trim(), 'return self.pages.pop()')
  assert.equal(editor.selection.active.character, previous.resume.column)
  const updated = await commands.executeCommand('codeAtlas.journal')
  assert.equal(updated.history[0].resume.line, previous.resume.line)
  await workspace.getConfiguration('codeAtlas').update('journal.enabled', false, vscode.ConfigurationTarget.Workspace)
  assert.equal(await commands.executeCommand('codeAtlas.journal'), undefined)
  console.log('CodeAtlas persisted history, moved code and one-click resume passed')
}
