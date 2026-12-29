import * as vscode from 'vscode'
import { randomBytes } from 'node:crypto'
import type { Parsed, Position } from '../model'
import type { Workspace } from '../workspace'
import { exercise, explanationPrompt } from './exercise'
import { Journal, JournalView } from './journal'
import type { Place } from './location'
import type { Notes, Snapshot } from './record'

import { configureAI, ContextModels } from './models'
import { ModelError, recapPrompt } from './api'

const explain = 'codeAtlas.explainExercise'
const journalCommand = 'codeAtlas.journal'
type Action = { type: string; ticket?: number; index?: number; notes?: Notes }

class Page {
  ticket = 0
  ready = false
  automatic = false
  private token?: vscode.CancellationTokenSource
  private prompt = ''
  private reply: object = {}
  private content?: object
  readonly panel: vscode.WebviewPanel
  constructor(private models: ContextModels, base: vscode.Uri, private id: string, title: string, receive: (message: Action) => void, closed: () => void) {
    const root = vscode.Uri.joinPath(base, 'media', 'context')
    const panel = this.panel = vscode.window.createWebviewPanel(id, title, vscode.ViewColumn.Beside, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [root]
    })
    const web = panel.webview
    const asset = (name: string) => web.asWebviewUri(vscode.Uri.joinPath(root, name))
    const nonce = randomBytes(16).toString('hex')
    const listener = web.onDidReceiveMessage(msg => {
      if (msg?.type === 'ready') {
        this.ready = true
        if (this.content) this.send({ ...this.content, ai: this.reply })
      } else if (msg && msg.ticket === this.ticket) {
        if (msg.type === 'ai') void this.assist(false)
        else if (msg.type === 'configure') void vscode.commands.executeCommand(configureAI)
        else if (msg.type === 'stop') { this.cancel(); this.result({ notice: '已停止。' }) }
        else receive(msg)
      }
    })
    panel.onDidDispose(() => { this.cancel(); listener.dispose(); closed() })
    web.html = '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ' + web.cspSource + '; script-src \'nonce-' + nonce + '\';">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<link rel="stylesheet" href="' + asset('view.css') + '"></head><body><main id="app"></main>' +
      '<script nonce="' + nonce + '" src="' + asset('view.js') + '"></script></body></html>'
  }
  show(content: object, prompt = '') {
    if (this.prompt !== prompt) {
      this.cancel()
      this.prompt = prompt
      this.reply = {}
    }
    this.ticket++
    this.content = content
    this.send({ ...content, ai: this.reply })
    const auto = this.automatic
    this.automatic = false
    if (auto && this.models.automatic && !Object.keys(this.reply).length) void this.assist(true)
  }

  private result(value: object) {
    this.reply = value
    this.send({ type: 'ai', ...value })
  }
  private cancel() {
    this.token?.cancel()
    this.token?.dispose()
    this.token = undefined
  }
  private async assist(auto: boolean) {
    if (!this.prompt || this.token || !vscode.workspace.isTrusted) return
    const token = this.token = new vscode.CancellationTokenSource()
    this.result({ busy: true })
    try {
      const text = await this.models.run(this.prompt, this.id === explain ? 'exercise' : 'journal', auto, token.token)
      if (this.token === token) this.result(text ? { text } : {})
    } catch (err) {
      if (this.token === token) this.result({ notice: err instanceof ModelError ? err.message : '无法连接模型，仍可查看本地分析。' })
    } finally {
      if (this.token === token) { token.dispose(); this.token = undefined }
    }
  }

  send(content: object) {
    if (this.ready) void this.panel.webview.postMessage({ ...content, ticket: this.ticket })
  }
}

export class ContextPanels implements vscode.Disposable {
  private problems?: Page
  private records?: Page
  private problemFile?: Parsed
  private selected?: string
  private hasExercise?: boolean
  private links: Place[] = []
  private listeners: vscode.Disposable[] = []
  private refreshLens = new vscode.EventEmitter<void>()
  private revision = 0

  constructor(private base: vscode.Uri, private workspace: Workspace, private journal: Journal, private models: ContextModels,
    private editor: () => vscode.TextEditor | undefined, private jump: (position: Position) => Promise<void>) {
    this.listeners.push(this.refreshLens,
      vscode.commands.registerCommand(explain, (id: unknown) => this.openExercise(typeof id === 'string' ? id : undefined)),
      vscode.commands.registerCommand(journalCommand, () => this.openJournal()),
      vscode.languages.registerCodeLensProvider({ language: 'python' }, {
        onDidChangeCodeLenses: this.refreshLens.event,
        provideCodeLenses: (doc) => {
          if (!vscode.workspace.getConfiguration('codeAtlas', doc.uri).get('exerciseHints', true)) return []
          this.workspace.ensure(doc)
          const parsed = this.workspace.project.files.get(doc.uri.toString())
          const data = parsed && exercise(parsed)
          if (!data) return []
          return [new vscode.CodeLens(new vscode.Range(data.line - 1, 0, data.line - 1, 0),
            { title: '$(book) 用中文看题意', command: explain, tooltip: '查看题目要求、接口和示例', arguments: [data.uri] })]
        }
      }),
      vscode.window.onDidChangeActiveTextEditor(() => this.update()),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('codeAtlas.exerciseHints')) this.refreshLens.fire()
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.update(true)),
      workspace.onChange(() => this.update()),
      journal.onChange(() => { if (this.records) void this.refreshRecord() })
    )
    this.update()
  }

  private current() {
    const active = vscode.window.activeTextEditor?.document
    const doc = active?.languageId === 'python' ? active : this.editor()?.document
    return doc && !doc.isClosed ? this.workspace.project.files.get(doc.uri.toString()) : undefined
  }

  private update(force = false) {
    const here = this.current()
    const detected = !!here && !!exercise(here)
    if (this.hasExercise !== detected) {
      this.hasExercise = detected
      void vscode.commands.executeCommand('setContext', 'codeAtlas.hasExercise', detected)
    }
    if (!this.problems || !this.selected) return
    const file = this.workspace.project.files.get(this.selected)
    if (!force && file === this.problemFile) return
    this.problemFile = file
    const data = file && exercise(file)
    if (data) this.problems.panel.title = '题意 · ' + data.path
    this.problems.show({ type: 'exercise', data, trusted: vscode.workspace.isTrusted }, data ? explanationPrompt(data) : '')
  }

  private openExercise(id?: string) {
    const doc = this.editor()?.document
    if (doc && !doc.isClosed) this.workspace.ensure(doc)
    const file = id ? this.workspace.project.files.get(id) : this.current()
    const entry = file && exercise(file)
    if (!entry) {
      void vscode.window.showInformationMessage('当前文件没有足够的题目线索。可在文件开头写下题目说明、要求或示例。')
      return
    }
    this.selected = entry.uri
    if (!this.problems) {
      this.problems = new Page(this.models, this.base, explain, '题目说明', msg => void this.exerciseAction(msg), () => {
        this.selected = undefined
        this.problemFile = this.problems = undefined
      })
    } else this.problems.panel.reveal(undefined, false)
    this.problems.automatic = entry.needsAI
    this.update(true)
    return entry
  }

  private async exerciseAction(msg: Action) {
    const file = this.problemFile
    const page = this.problems
    if (!file || !page || this.workspace.project.files.get(file.uri) !== file) return
    const data = exercise(file)
    if (!data) return
    if (!Number.isSafeInteger(msg.index)) return
    if (msg.type === 'part') {
      const part = data.parts[msg.index!]
      const symbol = part && this.workspace.project.symbols.get(part.id)
      if (symbol) await this.jump(symbol)
    } else if (msg.type === 'example') {
      const line = data.examples[msg.index!]?.line
      if (!line) return
      const from = file.starts[line - 1], to = from + file.text.slice(from, file.starts[line]).trimEnd().length
      await this.jump({ uri: file.uri, from, to, line })
    }
  }

  private openJournal() {
    if (!this.records) {
      this.records = new Page(this.models, this.base, journalCommand, '开发记录', msg => void this.recordAction(msg), () => {
        this.records = undefined
        this.links = []
        this.revision++
      })
    } else this.records.panel.reveal(undefined, false)
    this.records.automatic = true
    return this.refreshRecord()
  }

  private async refreshRecord(): Promise<JournalView | undefined> {
    const revision = ++this.revision
    const data = await this.journal.read()
    if (revision !== this.revision || !this.records) return data
    this.links = []
    if (!data) {
      this.records.show({ type: 'journal', disabled: true, folder: !!vscode.workspace.workspaceFolders?.length })
      return
    }
    // Jump actions carry a local index. A webview cannot supply a file URI.
    const link = (p?: Place) => p && { path: p.path, line: p.line, name: p.name, index: this.links.push(p) - 1 }
    const serialize = (s: Snapshot) => {
      const item = (v: { text: string; detail?: string; at?: Place }) => ({ ...v, at: link(v.at) })
      return {
        time: s.time, scan: s.scan, resume: link(s.resume), edits: s.edits.map(e => ({ time: e.time, at: link(e.at) })),
        goals: s.goals.map(item), requirements: s.requirements.map(item), architecture: s.architecture.map(item),
        variables: s.variables.map(item), completed: s.completed.map(item), written: s.written.map(item),
        pending: s.pending.map(item), issues: s.issues.map(item), next: s.next.map(item)
      }
    }
    this.records.show({ type: 'journal', current: serialize(data.current), history: data.history.map(serialize), notes: data.notes, trusted: vscode.workspace.isTrusted }, recapPrompt(data.current))
    return data
  }

  private async recordAction(msg: Action) {
    if (msg.type === 'openSettings') return vscode.commands.executeCommand('workbench.action.openSettings', 'codeAtlas.journal')
    if (msg.type === 'clear') return vscode.commands.executeCommand('codeAtlas.clearJournal')
    if (!this.journal.enabled) return
    if (msg.type === 'save' && msg.notes) await this.journal.annotate(msg.notes)
    if (msg.type === 'jump' && Number.isSafeInteger(msg.index)) {
      const place = this.links[msg.index!]
      if (place) await this.journal.go(place)
    }
  }

  dispose() {
    this.records?.panel.dispose()
    this.problems?.panel.dispose()
    this.listeners.forEach(e => e.dispose())
  }
}
