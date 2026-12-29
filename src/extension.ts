import * as vscode from 'vscode'
import { randomBytes } from 'node:crypto'
import { hover, jumpCommand, workflowCommand } from './hover'
import { Position, testable } from './model'
import { Workspace } from './workspace'
import { WorkflowBuilder, workflowOwner } from './workflow'
import type { Project } from './project'
import { TestController, testingCommand } from './testing/controller'
import { ComplexityPanel } from './complexity/panel'
import { summarize } from './architecture'
import { dataFlow } from './dataflow'
import { ContextPanels } from './context/panels'
import { ContextModels } from './context/models'
import { Journal } from './context/journal'

const viewId = 'codeAtlas.graph'
type Request = { mode: 'local' | 'workflow' | 'testing' | 'overview' | 'data'; id?: string }

class Surface {
  ready = false
  request?: Request
  project?: Project
  ticket = 0
  workflowId?: string
  private positions: Position[] = []
  private dataPositions: Position[] = []
  private dataTicket = 0

  constructor(readonly view: vscode.WebviewView | vscode.WebviewPanel) { }

  workflow(project: Project, id: string, sequence: number) {
    const builder = new WorkflowBuilder(project)
    const data = builder.build(id)
    this.workflowId = data?.id
    this.positions = builder.positions
    if ('reveal' in this.view && data) this.view.title = '流程 · ' + data.name
    void this.view.webview.postMessage({ type: 'workflow', data, sequence, ticket: ++this.ticket })
  }

  data(project: Project, id: string, sequence: number) {
    const data = dataFlow(project, id)
    this.dataPositions = data?.steps || []
    void this.view.webview.postMessage({ type: 'data', data, sequence, ticket: ++this.dataTicket })
  }

  dataPosition(ticket: number, index: number) {
    if (ticket === this.dataTicket && Number.isSafeInteger(index)) return this.dataPositions[index]
  }

  update(project: Project) {
    if (this.project === project) return false
    this.workflowId = undefined
    this.positions = []
    this.dataPositions = []
    this.project = project
    return true
  }

  choices() {
    return this.positions.map((pos, index) => {
      const file = this.project!.files.get(pos.uri)!
      const label = file.text.slice(pos.from, pos.to).trim().replace(/\s+/g, ' ').slice(0, 150)
      return { label: label || '…', description: file.path + ':' + pos.line, index, from: pos.from }
    }).sort((a, b) => a.from - b.from)
  }

  position(ticket: number, index: number) {
    if (ticket === this.ticket && Number.isSafeInteger(index)) return this.positions[index]
  }
}

class Sidebar implements vscode.WebviewViewProvider, vscode.Disposable {
  private sidebar?: Surface
  private panel?: Surface
  private editor?: vscode.TextEditor
  private pending?: Request
  private hasWorkflow?: boolean

  private readonly tests: TestController
  private readonly base: vscode.Uri
  constructor(private workspace: Workspace, context: vscode.ExtensionContext, journal: Journal) {
    this.base = context.extensionUri
    this.tests = new TestController(context, workspace, vscode, message => {
      for (const surface of [this.sidebar, this.panel]) {
        if (surface?.ready) void surface.view.webview.postMessage(message)
      }
    }, pos => this.jump(pos), suite => journal.onTest(suite))
    context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => this.tests.refreshTrust()))
    this.setEditor(vscode.window.activeTextEditor)
  }

  setEditor(editor?: vscode.TextEditor) {
    if (editor?.document.languageId !== 'python') return
    if (this.editor?.document !== editor.document) this.workspace.ensure(editor.document)
    this.editor = editor
    this.render()
  }

  get pythonEditor() { return this.editor }

  async show(mode: Request['mode'] | 'panel' | 'testingPanel', id?: string) {
    const doc = this.editor?.document
    if (doc && !doc.isClosed) this.workspace.ensure(doc)
    const project = this.workspace.project
    if (id && !project.symbols.has(id)) return
    if (!id && mode !== 'data' && mode !== 'overview' && doc && this.editor && !doc.isClosed) {
      const hit = project.hit(doc.uri.toString(), doc.offsetAt(this.editor.selection.active))
      if (mode === 'local' || hit?.symbol.kind === 'class' || hit?.symbol.kind === 'function') id = hit?.symbol.id
    }
    if (mode === 'testingPanel') {
      const target = id ? project.symbols.get(id) : doc && !doc.isClosed && this.editor
        ? project.current(doc.uri.toString(), doc.offsetAt(this.editor.selection.active)) : undefined
      if (target && testable(target)) this.openPanel(target.id, 'testing')
      else void vscode.window.showInformationMessage('请将光标放在需要测试的函数或方法内。')
      return
    }
    if (mode === 'panel' || mode === 'workflow') {
      const active = doc && !doc.isClosed && this.editor ? project.current(doc.uri.toString(),
        doc.offsetAt(this.editor.selection.active)) : undefined
      const owner = workflowOwner(id ? project.symbols.get(id) : active)
      if (!owner) {
        void vscode.window.showInformationMessage('请将光标放在函数、方法或类中查看执行流程。')
        return
      }
      if (mode === 'panel') return this.openPanel(owner.id)
      id = owner.id
    }
    this.pending = { mode, id }
    await vscode.commands.executeCommand(viewId + '.focus')
    this.render()
  }

  async runTests(id?: string) {
    const doc = this.editor?.document
    if (doc && !doc.isClosed) this.workspace.ensure(doc)
    const project = this.workspace.project
    const s = id ? project.symbols.get(id) : doc && this.editor && !doc.isClosed ?
      project.current(doc.uri.toString(), doc.offsetAt(this.editor.selection.active)) : undefined
    if (!s || !testable(s)) {
      void vscode.window.showInformationMessage('请将光标放在需要测试的函数或方法内。')
      return
    }
    await this.show('testing', s.id)
    try { return await this.tests.runById(s.id) }
    catch (e) { void vscode.window.showWarningMessage(e instanceof Error ? e.message : '测试运行失败。') }
  }

  private openPanel(id: string, mode: 'testing' | 'workflow' = 'workflow') {
    if (this.panel && 'reveal' in this.panel.view) {
      this.panel.request = { mode, id }
      this.panel.view.reveal(undefined, false)
      this.render()
      return
    }
    const panel = vscode.window.createWebviewPanel('codeAtlas.workflow', mode === 'testing' ? '函数测试' : '工作流程', vscode.ViewColumn.Beside, {
      enableScripts: true, retainContextWhenHidden: true
    })
    this.panel = this.connect(panel)
    this.panel.request = { mode, id }
  }

  render() {
    const { project } = this.workspace
    const editor = this.editor
    const doc = editor?.document
    const offset = editor && doc && !doc.isClosed ? doc.offsetAt(editor.selection.start) : 0
    const uri = doc && !doc.isClosed ? doc.uri.toString() : ''
    const active = project.current(uri, offset)
    const current = active?.id
    const hit = project.hit(uri, offset)?.symbol
    const target = hit && (hit.kind === 'class' || hit.kind === 'function') ? hit : undefined
    const flowTarget = (editor?.selection.isEmpty ? workflowOwner(active) || target : target || workflowOwner(active))?.id
    if (this.hasWorkflow !== !!flowTarget) {
      this.hasWorkflow = !!flowTarget
      void vscode.commands.executeCommand('setContext', 'codeAtlas.hasWorkflow', this.hasWorkflow)
    }
    for (const surface of [this.sidebar, this.panel]) {
      if (!surface?.view.visible || !surface.ready) continue
      const request = surface === this.sidebar ? this.pending : surface.request
      const changed = surface.update(project)
      void surface.view.webview.postMessage({
        type: 'update', graph: changed ? project.graph() : undefined,
        current, flowTarget, focus: request?.id, local: request?.mode === 'local', workflow: request?.mode === 'workflow', testing: request?.mode === 'testing',
        overview: request?.mode === 'overview', data: request?.mode === 'data',
        cursor: uri && doc && !doc.isClosed ? { uri, offset, line: doc.positionAt(offset).line + 1 } : undefined,
        status: this.workspace.status()
      })
      if (surface === this.sidebar) this.pending = undefined
      else surface.request = undefined
    }
  }

  async chooseStep(id?: string, index?: number) {
    const surface = [this.panel, this.sidebar].find(s => s?.view.visible && s.workflowId && (!id || id === s.workflowId))
    if (!surface) {
      if (!id) void vscode.window.showInformationMessage('请先在 CodeAtlas 中打开工作流程。')
      return
    }
    const ticket = surface.ticket
    if (index === undefined) {
      const picked = await vscode.window.showQuickPick(surface.choices(), {
        placeHolder: '输入代码或行号，跳到对应的流程步骤', matchOnDescription: true
      })
      if (!picked) return
      index = picked.index
    }
    return this.jumpStep(surface, ticket, index)
  }

  private jumpStep(surface: Surface, ticket: number, index: number) {
    const pos = surface.position(ticket, index)
    if (pos && surface.project === this.workspace.project) return this.jump(pos)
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
      await vscode.window.showTextDocument(doc, {
        selection, preview: true, preserveFocus: false, viewColumn: this.editor?.viewColumn
      })
    } catch {
      void vscode.window.showWarningMessage('无法打开这个位置，请刷新 CodeAtlas。')
    }
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.sidebar = this.connect(view)
  }

  private connect(view: vscode.WebviewView | vscode.WebviewPanel) {
    const surface = new Surface(view)
    const panel = 'reveal' in view
    const webview = view.webview
    const dir = vscode.Uri.joinPath(this.base, 'media')
    webview.options = { enableScripts: true, localResourceRoots: [dir] }
    const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(dir, name))
    const nonce = randomBytes(16).toString('hex')
    const listeners = [
      webview.onDidReceiveMessage(msg => {
        const project = this.workspace.project
        if (msg?.type === 'ready') {
          surface.ready = true
          surface.project = undefined // A restored webview needs an initial graph even if the index is unchanged.
          this.render()
        } else if (msg?.type === 'jump' && typeof msg.id === 'string') {
          const s = project.symbols.get(msg.id)
          if (s) void this.jump(s)
        } else if (msg?.type === 'workflow' && typeof msg.id === 'string' && Number.isSafeInteger(msg.sequence)) {
          surface.workflow(project, msg.id, msg.sequence)
        } else if (msg?.type === 'overview' && !panel && Number.isSafeInteger(msg.sequence)) {
          void webview.postMessage({ type: 'overview', data: summarize(project), sequence: msg.sequence })
        } else if (msg?.type === 'data' && !panel && typeof msg.id === 'string' && Number.isSafeInteger(msg.sequence)) {
          surface.data(project, msg.id, msg.sequence)
        } else if (msg?.type === 'dataStep' && surface.project === project) {
          const pos = surface.dataPosition(msg.ticket, msg.index)
          if (pos) void this.jump(pos)
        } else if (msg?.type === 'testing' && typeof msg.id === 'string') {
          const s = project.symbols.get(msg.id)
          if (!s || !testable(s)) return
          if (msg.action === 'expand') this.openPanel(s.id, 'testing')
          else {
            if (panel && msg.action === 'open') view.title = '测试 · ' + (s.parent?.kind === 'class' ? s.parent.name + '.' : '') + s.name
            void this.tests.handle(msg)
          }
        } else if (msg?.type === 'leaveWorkflow') {
          surface.workflowId = undefined
        } else if (msg?.type === 'step') {
          void this.jumpStep(surface, msg.ticket, msg.index)
        } else if (msg?.type === 'expand' && typeof msg.id === 'string') {
          const owner = workflowOwner(project.symbols.get(msg.id))
          if (owner) this.openPanel(owner.id)
        } else if (msg?.type === 'refresh') void this.workspace.refresh()
      }),
      panel ? view.onDidChangeViewState(() => this.render()) : view.onDidChangeVisibility(() => this.render())
    ]
    view.onDidDispose(() => {
      listeners.forEach(l => l.dispose())
      if (this.sidebar === surface) this.sidebar = undefined
      if (this.panel === surface) this.panel = undefined
    })
    webview.html = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${asset('graph.css')}">
<link rel="stylesheet" href="${asset('workflow.css')}">
<link rel="stylesheet" href="${asset('testing.css')}">
<link rel="stylesheet" href="${asset('structure.css')}">
<title>Python 架构</title></head>
<body data-panel="${panel}"><main id="app"></main>
<script nonce="${nonce}" src="${asset('workflow.js')}"></script>
<script nonce="${nonce}" src="${asset('testing.js')}"></script>
<script nonce="${nonce}" src="${asset('structure.js')}"></script>
<script nonce="${nonce}" src="${asset('graph.js')}"></script></body></html>`
    return surface
  }

  dispose() {
    this.tests.dispose()
    if (this.panel && 'reveal' in this.panel.view) this.panel.view.dispose()
  }
}

let journal: Journal | undefined

export async function activate(context: vscode.ExtensionContext) {
  const workspace = new Workspace()
  journal = await Journal.open(context, workspace)
  const sidebar = new Sidebar(workspace, context, journal)
  const models = new ContextModels(context, vscode)
  context.subscriptions.push(journal, workspace, sidebar, models,
    new ContextPanels(context.extensionUri, workspace, journal, models, () => sidebar.pythonEditor, pos => sidebar.jump(pos)),
    new ComplexityPanel(context.extensionUri, workspace, () => sidebar.pythonEditor, pos => sidebar.jump(pos)),
    vscode.window.registerWebviewViewProvider(viewId, sidebar),
    workspace.onChange(() => sidebar.render()),
    vscode.window.onDidChangeActiveTextEditor(editor => sidebar.setEditor(editor)),
    vscode.window.onDidChangeTextEditorSelection(e => {
      if (e.textEditor === vscode.window.activeTextEditor) sidebar.setEditor(e.textEditor)
    }),
    vscode.commands.registerCommand(testingCommand, id => sidebar.show('testing', typeof id === 'string' ? id : undefined)),
    vscode.commands.registerCommand('codeAtlas.testingPanel', id => sidebar.show('testingPanel', typeof id === 'string' ? id : undefined)),
    vscode.commands.registerCommand('codeAtlas.runTests', id => sidebar.runTests(typeof id === 'string' ? id : undefined)),
    vscode.commands.registerCommand('codeAtlas.refresh', () => workspace.refresh()),
    vscode.commands.registerCommand('codeAtlas.overview', () => sidebar.show('overview')),
    vscode.commands.registerCommand('codeAtlas.dataFlow', () => sidebar.show('data')),
    vscode.commands.registerCommand('codeAtlas.local', () => sidebar.show('local')),
    vscode.commands.registerCommand('codeAtlas.workflowStep', (id, index) =>
      sidebar.chooseStep(typeof id === 'string' ? id : undefined, typeof index === 'number' ? index : undefined)),
    vscode.commands.registerCommand('codeAtlas.workflowPanel', id => sidebar.show('panel', typeof id === 'string' ? id : undefined)),
    vscode.commands.registerCommand(workflowCommand, id => sidebar.show('workflow', typeof id === 'string' ? id : undefined)),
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

export async function deactivate() {
  await journal?.stop()
}
