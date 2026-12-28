import * as vscode from 'vscode'
import { randomBytes } from 'node:crypto'
import { hover, jumpCommand } from './hover'
import { Position } from './model'
import { Workspace } from './workspace'

const viewId = 'codeAtlas.graph'
class Sidebar implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView
  private editor?: vscode.TextEditor
  private ready = false
  private local = false
  constructor(private workspace: Workspace, private base: vscode.Uri) {
    this.setEditor(vscode.window.activeTextEditor)
  }

  setEditor(editor?: vscode.TextEditor) {
    if (editor?.document.languageId !== 'python') return
    if (this.editor?.document !== editor.document) this.workspace.ensure(editor.document)
    this.editor = editor
    this.render(false)
  }

  async showLocal() {
    this.local = true
    await vscode.commands.executeCommand(viewId + '.focus')
    this.render(true)
  }

  render(full = true) {
    if (!this.view?.visible || !this.ready) return
    const { project } = this.workspace
    const editor = this.editor
    const doc = editor?.document
    const offset = editor && doc && !doc.isClosed ? doc.offsetAt(editor.selection.active) : 0
    const uri = doc?.uri.toString() || ''
    const current = project.current(uri, offset)?.id
    const focus = this.local ? project.hit(uri, offset)?.symbol.id || current : undefined
    void this.view.webview.postMessage({
      type: 'update', graph: full ? project.graph() : undefined,
      current, focus, local: this.local, status: this.workspace.status()
    })
    this.local = false
  }

  async jump(pos: Position) {
    const file = this.workspace.project.files.get(pos.uri)
    if (!file) return
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(file.uri))
      if (doc.getText() !== file.text) {
        this.workspace.ensure(doc)
        void vscode.window.showInformationMessage('代码已更改，已更新架构图，请重新选择位置。')
        return
      }
      const selection = new vscode.Range(doc.positionAt(pos.from), doc.positionAt(pos.to))
      await vscode.window.showTextDocument(doc, { selection, preview: true, preserveFocus: false })
    } catch {
      void vscode.window.showWarningMessage('无法打开这个位置，请刷新 CodeAtlas。')
    }
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view
    this.ready = false
    const webview = view.webview
    const dir = vscode.Uri.joinPath(this.base, 'media')
    webview.options = { enableScripts: true, localResourceRoots: [dir] }
    const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(dir, name))
    const nonce = randomBytes(16).toString('hex')
    const listeners = [
      webview.onDidReceiveMessage(msg => {
        if (msg?.type === 'ready') {
          this.ready = true
          this.render()
        } else if (msg?.type === 'jump' && typeof msg.id === 'string') {
          const s = this.workspace.project.symbols.get(msg.id)
          if (s) void this.jump(s)
        } else if (msg?.type === 'refresh') void this.workspace.refresh()
      }),
      view.onDidChangeVisibility(() => this.render())
    ]
    view.onDidDispose(() => {
      listeners.forEach(l => l.dispose())
      if (this.view === view) this.view = undefined
    })
    webview.html = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${asset('graph.css')}">
<title>Python 架构</title></head>
<body><main id="app"></main>
<script nonce="${nonce}" src="${asset('graph.js')}"></script></body></html>`
  }
}

export function activate(context: vscode.ExtensionContext) {
  const workspace = new Workspace()
  const sidebar = new Sidebar(workspace, context.extensionUri)
  context.subscriptions.push(workspace,
    vscode.window.registerWebviewViewProvider(viewId, sidebar),
    workspace.onChange(() => sidebar.render()),
    vscode.window.onDidChangeActiveTextEditor(editor => sidebar.setEditor(editor)),
    vscode.window.onDidChangeTextEditorSelection(e => {
      if (e.textEditor === vscode.window.activeTextEditor) sidebar.setEditor(e.textEditor)
    }),
    vscode.commands.registerCommand('codeAtlas.refresh', () => workspace.refresh()),
    vscode.commands.registerCommand('codeAtlas.local', () => sidebar.showLocal()),
    vscode.commands.registerCommand(jumpCommand, (id: string, uri: string, offset: number) => {
      const s = workspace.project.symbols.get(id)
      if (!s || typeof offset !== 'number') return
      const hit = workspace.project.hit(uri, offset)
      if (hit?.from === offset && (hit.symbol === s || hit.symbol.parent === s ||
          (hit.symbol.parent?.name === '__init__' && hit.symbol.parent.parent === s))) return sidebar.jump(hit)
    }),
    vscode.languages.registerHoverProvider({ language: 'python' }, {
      provideHover(doc, pos) {
        if (!vscode.workspace.getConfiguration('codeAtlas', doc).get('hover', true)) return
        workspace.ensure(doc)
        return hover(workspace.project, doc, pos)
      }
    }))
  void workspace.refresh()
}
