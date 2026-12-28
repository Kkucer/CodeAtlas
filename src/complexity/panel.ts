import * as vscode from 'vscode'
import { randomBytes } from 'node:crypto'
import type { Workspace } from '../workspace'
import type { Position, SymbolInfo } from '../model'
import { qualifiedName } from './analyzer'
import { ComplexitySession } from './session'

const command = 'codeAtlas.complexity'

export class ComplexityPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel
  private ready = false
  private pinned?: string
  private active?: string
  private session = new ComplexitySession()
  private registration: vscode.Disposable

  constructor(private base: vscode.Uri, private workspace: Workspace,
    private editor: () => vscode.TextEditor | undefined, private jump: (pos: Position) => Promise<void>) {
    this.registration = vscode.commands.registerCommand(command, (id?: unknown) => this.open(typeof id === 'string' ? id : undefined))
  }

  private current(): SymbolInfo | undefined {
    const editor = this.editor()
    if (!editor || editor.document.isClosed) return
    const doc = editor.document
    const offset = doc.offsetAt(editor.selection.active)
    const uri = doc.uri.toString()
    const symbol = this.workspace.project.current(uri, offset)
    if (symbol?.kind === 'function') return symbol
    const hit = this.workspace.project.hit(uri, offset)?.symbol
    if (hit?.kind === 'function') return hit
  }

  private async choose() {
    const project = this.workspace.project
    const here = this.editor()?.document.uri.toString()
    const functions = [...project.symbols.values()].filter(s => s.kind === 'function')
    if (!functions.length) {
      void vscode.window.showInformationMessage('请先打开一个包含函数或方法的 Python 文件。')
      return
    }
    const options = functions.sort((a, b) => Number(b.uri === here) - Number(a.uri === here)).map(fn => ({
      label: qualifiedName(fn), description: project.files.get(fn.uri)!.path + ':' + fn.line, id: fn.id
    }))
    const pick = await vscode.window.showQuickPick(options, { placeHolder: '选择要分析的函数或方法', matchOnDescription: true })
    if (pick && this.workspace.project.symbols.get(pick.id)?.kind === 'function') return pick.id
  }

  private async open(id?: string) {
    const doc = this.editor()?.document
    if (doc && !doc.isClosed) this.workspace.ensure(doc)
    if (id && this.workspace.project.symbols.get(id)?.kind !== 'function') return
    const current = this.current()
    if (!id && !current) id = await this.choose()
    if (!id && !current) return
    this.pinned = id
    this.active = id || current?.id
    if (!this.panel) this.connect()
    else this.panel.reveal(undefined, false)
    this.update(true)
    return this.session.summary
  }

  update(force = false) {
    if (!this.panel?.visible) return
    const project = this.workspace.project
    const focus = this.pinned || this.current()?.id || this.active
    const id = focus && project.symbols.get(focus)?.kind === 'function' ? focus : undefined
    this.active = id
    if (!force && this.session.project === project && this.session.id === id) return
    const result = this.session.open(project, id)
    if (!this.ready) return
    this.panel.title = result.summary ? '复杂度 · ' + result.summary.name : '复杂度分析'
    void this.panel.webview.postMessage({ ...result, pinned: !!this.pinned })
  }

  private connect() {
    const dir = vscode.Uri.joinPath(this.base, 'media', 'complexity')
    const panel = this.panel = vscode.window.createWebviewPanel(command, '复杂度分析', vscode.ViewColumn.Beside, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dir]
    })
    const webview = panel.webview
    const events = [
      panel.onDidChangeViewState(() => this.update()),
      this.workspace.onChange(() => this.update()),
      vscode.window.onDidChangeActiveTextEditor(() => this.update()),
      vscode.window.onDidChangeTextEditorSelection(e => {
        if (e.textEditor === vscode.window.activeTextEditor) this.update()
      }),
      webview.onDidReceiveMessage(async msg => {
        if (!msg || this.panel !== panel) return
        if (msg.type === 'ready') {
          this.ready = true
          this.update(true)
          return
        }
        if (msg.type === 'choose') {
          const id = await this.choose()
          if (id && this.panel === panel) { this.pinned = id; this.update(true) }
          return
        }
        if (msg.type === 'pin') {
          this.pinned = this.pinned ? undefined : this.active
          this.update(true)
          return
        }
        const project = this.workspace.project
        if (!this.session.valid(project, msg.ticket)) return
        if (msg.type === 'definition') {
          const fn = project.symbols.get(this.session.id!)
          if (fn) await this.jump(fn)
        } else if (msg.type === 'explain') {
          const detail = this.session.explain(project, msg.ticket, msg.request, msg.metric)
          if (detail) void webview.postMessage(detail)
        } else if (msg.type === 'source') {
          const pos = this.session.location(project, msg.ticket, msg.request, msg.index)
          if (pos) {
            // Following a helper into a different file must not replace this derivation.
            if (!this.pinned && this.active) {
              this.pinned = this.active
              void webview.postMessage({ type: 'pinned', pinned: true })
            }
            await this.jump(pos)
          }
        }
      })
    ]
    panel.onDidDispose(() => {
      events.forEach(e => e.dispose())
      if (this.panel === panel) {
        this.panel = undefined
        this.ready = false
        this.session = new ComplexitySession()
        this.active = this.pinned = undefined
      }
    })
    const nonce = randomBytes(16).toString('hex')
    const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(dir, name))
    webview.html = '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ' + webview.cspSource + '; script-src \'nonce-' + nonce + '\';">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<link rel="stylesheet" href="' + asset('panel.css') + '"><title>复杂度分析</title></head>' +
      '<body><main id="analysis"></main><script nonce="' + nonce + '" src="' + asset('panel.js') + '"></script></body></html>'
  }

  dispose() {
    this.registration.dispose()
    this.panel?.dispose()
  }
}
