import * as vscode from 'vscode'
import type { Workspace } from '../workspace'
import type { Suite } from '../testing/lab'
import { Project } from '../project'
import { Activity, capture, Place, recent, relocate } from './location'
import { emptyNotes, Item, Notes, recap, signal, snapshot, Snapshot, TestSignal } from './record'
import { readme, Readme } from './readme'

const key = 'development.v1'
const configuration = () => vscode.workspace.getConfiguration('codeAtlas')
interface Saved { notes: Notes; history: Snapshot[]; tests: TestSignal[] }
interface Pending { uri: string; line: number; column: number; time: number }
export interface JournalView { current: Snapshot; history: Snapshot[]; notes: Notes; enabled: boolean }

// The extension's private workspace directory is stable across launches.
// Replace a single file atomically so an interrupted write keeps the last snapshot.
class JournalStore {
  constructor(private context: Pick<vscode.ExtensionContext, 'storageUri' | 'workspaceState'>) { }
  async load(): Promise<Saved | undefined> {
    const dir = this.context.storageUri
    if (!dir) return this.context.workspaceState.get<Saved>(key)
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, key + '.json'))
      const data = JSON.parse(Buffer.from(bytes).toString('utf8'))
      if (!Array.isArray(data?.history) || !Array.isArray(data?.tests) || !data.notes) throw Error('Invalid journal')
      return data
    } catch (error) {
      if ((error as vscode.FileSystemError).code !== 'FileNotFound') {
        console.warn('CodeAtlas 无法恢复开发记录', error)
        void vscode.window.showWarningMessage('上次的开发记录无法读取。已保留项目源文件。')
      }
    }
  }
  async write(data?: Saved) {
    const dir = this.context.storageUri
    if (!dir) return this.context.workspaceState.update(key, data)
    const file = vscode.Uri.joinPath(dir, key + '.json')
    const temp = vscode.Uri.joinPath(dir, key + '.tmp')
    const fs = vscode.workspace.fs
    if (!data) {
      for (const uri of [file, temp]) {
        try { await fs.delete(uri) } catch (error) { if ((error as vscode.FileSystemError).code !== 'FileNotFound') throw error }
      }
      return
    }
    const bytes = Buffer.from(JSON.stringify(data))
    await fs.createDirectory(dir)
    await fs.writeFile(temp, bytes)
    await fs.rename(temp, file, { overwrite: true })
  }
}

function inWorkspace(uri: string) {
  const address = vscode.Uri.parse(uri)
  return address.scheme !== 'untitled' && !!vscode.workspace.getWorkspaceFolder(address)
}
function eligible(doc?: vscode.TextDocument): doc is vscode.TextDocument {
  return !!doc && doc.languageId === 'python' && !doc.isClosed && !doc.isUntitled && inWorkspace(doc.uri.toString())
}
function position(doc: vscode.TextDocument, location: vscode.Position): Pending {
  return { uri: doc.uri.toString(), line: location.line + 1, column: location.character, time: Date.now() }
}

// The previous session stays immutable while the new session is being recorded.
// Restoring VS Code tabs must not replace the location behind the welcome action.
export class Journal implements vscode.Disposable {
  private past: Snapshot[]
  private notes: Notes
  private tests: TestSignal[]
  private listeners: vscode.Disposable[] = []
  private change = new vscode.EventEmitter<void>()
  readonly onChange = this.change.event
  private started = false
  private welcomed = false
  private timer?: NodeJS.Timeout
  private readTimer?: NodeJS.Timeout
  private readmes: Readme[] = []
  private reading?: Promise<void>
  private pending: Pending[] = []
  private cursor?: Pending
  private edits: Activity[]
  private time = 0
  private dirty = false
  private newSession = false
  private view?: JournalView
  private saving: Promise<void> = Promise.resolve()
  private index?: Project
  private scoped?: Project
  private closed = false

  static async open(context: vscode.ExtensionContext, workspace: Workspace) {
    const storage = new JournalStore(context)
    return new Journal(storage, workspace, await storage.load())
  }

  private constructor(private storage: JournalStore, private workspace: Workspace, stored?: Saved) {
    this.past = stored?.history || []
    this.edits = this.past[0]?.edits || []
    this.notes = stored?.notes || emptyNotes()
    this.tests = stored?.tests || []
    const watcher = vscode.workspace.createFileSystemWatcher('**/[Rr][Ee][Aa][Dd][Mm][Ee].md')
    this.listeners.push(watcher, this.change,
      watcher.onDidChange(() => this.refreshReadme()), watcher.onDidCreate(() => this.refreshReadme()), watcher.onDidDelete(() => this.refreshReadme()),
      workspace.onChange(() => {
        if (workspace.scanning) return
        if (!this.started) void this.start()
        else this.schedule(false)
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => { this.index = undefined; this.refreshReadme() }),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (!e.affectsConfiguration('codeAtlas.journal')) return
        this.view = undefined
        if (!this.enabled) { this.pending = []; this.cursor = undefined; this.dirty = false; this.change.fire() }
        else { this.refreshReadme(); this.track(vscode.window.activeTextEditor) }
      }),
      vscode.window.onDidChangeActiveTextEditor(editor => this.track(editor)),
      vscode.window.onDidChangeTextEditorSelection(e => {
        if (e.textEditor === vscode.window.activeTextEditor) this.track(e.textEditor)
      }),
      vscode.workspace.onDidChangeTextDocument(e => {
        if (!this.enabled || !e.contentChanges.length) return
        const doc = e.document
        if (/\/readme\.md$/i.test(doc.uri.path)) { this.refreshReadme(); return }
        if (!eligible(doc)) return
        const change = e.contentChanges[0]
        const edit = position(doc, doc.positionAt(change.rangeOffset))
        this.pending = [...this.pending.slice(-11), edit]
        this.cursor = position(doc, doc.positionAt(change.rangeOffset + change.text.length))
        this.schedule(true)
      }),
      vscode.workspace.onDidSaveTextDocument(doc => {
        if (!this.enabled || !eligible(doc)) return
        this.schedule(true, 75)
      }),
      vscode.languages.onDidChangeDiagnostics(e => {
        if (e.uris.some(u => workspace.project.files.has(u.toString()))) this.schedule(false)
      }),
      vscode.workspace.onDidRenameFiles(e => {
        if (!this.enabled) return
        for (const { oldUri, newUri } of e.files) this.rename(oldUri, newUri)
      }),
      vscode.commands.registerCommand('codeAtlas.resume', () => this.resume()),
      vscode.commands.registerCommand('codeAtlas.clearJournal', () => this.clear())
    )
  }

  get enabled() { return !!vscode.workspace.workspaceFolders?.length && configuration().get('journal.enabled', true) }
  private project() {
    const all = this.workspace.project
    if (this.index !== all || !this.scoped) {
      const files = [...all.files.values()].filter(f => inWorkspace(f.uri))
      this.scoped = files.length === all.files.size ? all : new Project(files)
      this.index = all
    }
    return this.scoped
  }

  private async start() {
    if (this.started || this.closed) return
    this.started = true
    if (!this.enabled) return
    const last = this.past[0]
    if (!last) this.track(vscode.window.activeTextEditor)
    this.reading = this.loadReadme()
    await this.reading
    if (!this.enabled || this.closed || !last || this.welcomed || !configuration().get('journal.showOnOpen', true)) return
    this.welcomed = true
    const actions = last.resume ? ['回到上次位置', '查看开发记录'] : ['查看开发记录']
    void vscode.window.showInformationMessage('CodeAtlas · ' + recap(last), ...actions).then(async action => {
      if (this.closed || !this.enabled || this.past[0] !== last) return
      if (action === actions[0] && last.resume) await this.go(last.resume)
      else if (action === '查看开发记录') await vscode.commands.executeCommand('codeAtlas.journal')
    })
  }

  private refreshReadme() {
    if (!this.enabled || this.closed) return
    clearTimeout(this.readTimer)
    this.readTimer = setTimeout(() => { this.reading = this.loadReadme() }, 400)
  }

  private async loadReadme() {
    const result: Readme[] = []
    for (const folder of vscode.workspace.workspaceFolders || []) {
      for (const name of ['README.md', 'Readme.md', 'readme.md']) {
        try {
          const uri = vscode.Uri.joinPath(folder.uri, name)
          const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString() && !d.isClosed)
          if (!doc && (await vscode.workspace.fs.stat(uri)).size > 160 * 1024) continue
          const text = doc ? doc.getText() : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8')
          result.push(readme(text))
          break
        } catch { /* A project may not have a README. */ }
      }
    }
    if (this.closed) return
    this.readmes = result
    this.schedule(false, 50)
  }

  private track(editor?: vscode.TextEditor) {
    if (!this.enabled || !this.started || !editor || !eligible(editor.document)) return
    const next = position(editor.document, editor.selection.active)
    if (this.cursor && this.cursor.uri === next.uri && this.cursor.line === next.line && this.cursor.column === next.column) return
    this.cursor = next
    this.schedule(true)
  }

  private schedule(activity: boolean, delay = 650) {
    if (!this.enabled || this.closed) return
    this.dirty = true
    if (activity) {
      this.time = Date.now()
      this.newSession = true
    }
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.flush(), delay)
  }

  private diagnostics(project: Project) {
    const items: Item[] = []
    for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
      const file = project.files.get(uri.toString())
      if (!file) continue
      for (const d of diagnostics) {
        if (d.severity !== vscode.DiagnosticSeverity.Error) continue
        items.push({
          text: d.message.split('\n')[0].slice(0, 140), detail: d.source || '编辑器诊断',
          at: { path: file.path, uri: file.uri, line: d.range.start.line + 1, column: d.range.start.character }
        })
        if (items.length >= 8) return items
      }
    }
    return items
  }

  onTest(suite: Suite) {
    if (!this.enabled || !inWorkspace(suite.target.uri)) return
    const value = signal(this.project(), suite)
    this.tests = this.tests.filter(s => s.id !== suite.target.id)
    if (value) this.tests = [value, ...this.tests].slice(0, 24)
    this.schedule(true, 100)
  }

  private build(): JournalView {
    const project = this.project()
    for (const update of this.pending) {
      const at = capture(project, update.uri, update.line, update.column)
      if (at) this.edits = recent(this.edits, { at, time: update.time })
    }
    this.pending = []
    const cursor = this.cursor
    const resume = (cursor && capture(project, cursor.uri, cursor.line, cursor.column)) ||
      this.edits.find(e => project.files.has(e.at.uri))?.at || this.past[0]?.resume
    const current = snapshot(project, {
      resume, time: this.time || Date.now(), edits: this.edits, notes: this.notes,
      readmes: this.readmes, tests: this.tests, diagnostics: this.diagnostics(project), scan: this.workspace.status()
    })
    return { current, history: this.past, notes: this.notes, enabled: this.enabled }
  }

  private save(value: Saved | undefined) {
    this.saving = this.saving.then(() => this.storage.write(value)).catch(error => {
      console.warn('CodeAtlas 无法保存开发记录', error)
      void vscode.window.showWarningMessage('CodeAtlas 无法保存本次开发记录。请检查工作区存储。')
    })
    return this.saving
  }

  async flush(force = false) {
    if (!this.enabled || (!force && (!this.dirty || this.workspace.scanning))) return this.saving
    clearTimeout(this.timer)
    this.dirty = false
    for (const doc of vscode.workspace.textDocuments) {
      if (eligible(doc) && this.pending.some(update => update.uri === doc.uri.toString())) this.workspace.ensure(doc)
    }
    this.view = this.build()
    if (this.newSession) {
      const history = [this.view.current, ...this.past].slice(0, 10)
      void this.save({ history, notes: this.notes, tests: this.tests })
    }
    this.change.fire()
    return this.saving
  }

  async read() {
    if (!this.enabled) return
    if (!this.started) await this.start()
    await this.reading
    if (!this.view || this.dirty) await this.flush(true)
    return this.view
  }

  async annotate(notes: Notes) {
    if (!this.enabled) return
    const result = emptyNotes()
    for (const k of Object.keys(result) as (keyof Notes)[]) {
      if (typeof notes?.[k] !== 'string') return
      result[k] = notes[k].trim().slice(0, 1200)
    }
    this.notes = result
    this.schedule(true)
    await this.flush(true)
  }

  async resume() {
    if (!this.enabled) { void vscode.window.showInformationMessage('请在项目工作区启用开发记录。'); return }
    const target = this.past[0]?.resume || (await this.read())?.current.resume
    if (target) return this.go(target)
    void vscode.window.showInformationMessage('还没有可恢复的 Python 工作位置。')
  }

  async go(at: Place) {
    if (!this.enabled) return
    try {
      if (!inWorkspace(at.uri)) throw Error()
      const uri = vscode.Uri.parse(at.uri)
      const doc = await vscode.workspace.openTextDocument(uri)
      if (!eligible(doc)) throw Error()
      this.workspace.ensure(doc)
      const file = this.project().files.get(at.uri)
      if (!file) throw Error()
      const { offset } = relocate(file, at)
      const p = doc.positionAt(offset)
      const editor = await vscode.window.showTextDocument(doc, {
        preview: false, selection: new vscode.Range(p, p),
        viewColumn: vscode.window.visibleTextEditors.find(e => eligible(e.document))?.viewColumn || vscode.ViewColumn.One
      })
      editor.selection = new vscode.Selection(p, p)
      editor.revealRange(editor.selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport)
      return { path: file.path, line: p.line + 1, column: p.character }
    } catch {
      void vscode.window.showWarningMessage('无法恢复 ' + at.path + '，文件可能已移动、删除或超出分析范围。')
    }
  }

  private rename(from: vscode.Uri, to: vscode.Uri) {
    if (!inWorkspace(to.toString())) return
    const move = (at?: Place | Pending) => {
      if (!at || at.uri !== from.toString()) return
      at.uri = to.toString()
      if ('path' in at) at.path = vscode.workspace.asRelativePath(to, false)
    }
    move(this.cursor)
    this.pending.forEach(move)
    this.edits.forEach(e => move(e.at))
    for (const entry of this.past) {
      move(entry.resume)
      entry.edits.forEach(e => move(e.at))
      for (const list of [entry.goals, entry.requirements, entry.architecture, entry.variables, entry.completed, entry.pending, entry.written, entry.issues, entry.next]) {
        list.forEach(item => move(item.at))
      }
    }
    this.schedule(true)
  }

  private async clear() {
    const answer = await vscode.window.showWarningMessage('清除这个工作区的开发记录和手动补充？项目文件与测试用例会保留。', { modal: true }, '清除记录')
    if (answer !== '清除记录') return
    this.cursor = this.view = undefined
    this.notes = emptyNotes()
    this.past = []
    this.pending = []
    this.edits = []
    this.tests = []
    this.time = 0
    this.dirty = this.newSession = false
    await this.save(undefined)
    this.change.fire()
  }

  async stop() {
    if (this.closed) return this.saving
    this.closed = true
    clearTimeout(this.readTimer)
    clearTimeout(this.timer)
    if (this.dirty && this.newSession) await this.flush(true)
    await this.saving
  }
  dispose() {
    void this.stop()
    this.listeners.forEach(listener => listener.dispose())
  }
}
