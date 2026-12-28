import * as vscode from 'vscode'
import { Parsed } from './model'
import { parse } from './parse'
import { Project } from './project'

const pattern = '**/*.{py,pyw}'
const excluded = '**/{.git,.venv,venv,env,.tox,.nox,__pycache__,site-packages,node_modules,build,dist}/**'
const maxBytes = 512 * 1024
const python = (doc: vscode.TextDocument) => doc.languageId === 'python' && !doc.isClosed

export class Workspace implements vscode.Disposable {
  private readonly parsed = new Map<string, Parsed>()
  private readonly skipped = new Set<string>()
  private readonly listeners: vscode.Disposable[] = []
  private readonly change = new vscode.EventEmitter<void>()
  readonly onChange = this.change.event
  private files = new Set<string>()
  private generation = 0
  private editTimer?: NodeJS.Timeout
  private scanTimer?: NodeJS.Timeout
  private readonly pending = new Map<string, vscode.Uri>()
  private changedTimer?: NodeJS.Timeout
  private dirty = new Set<vscode.TextDocument>()
  project = new Project([])
  scanning = false
  limited = false
  error = ''

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern)
    this.listeners.push(this.change, watcher,
      watcher.onDidCreate(() => this.scheduleScan()),
      watcher.onDidDelete(() => this.scheduleScan()),
      watcher.onDidChange(uri => {
        const key = uri.toString()
        if (!this.files.has(key) || this.isOpen(key)) return
        this.pending.set(key, uri)
        clearTimeout(this.changedTimer)
        this.changedTimer = setTimeout(() => void this.refreshChanged(), 200)
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleScan()),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('codeAtlas.maxFiles')) this.scheduleScan()
      }),
      vscode.workspace.onDidOpenTextDocument(doc => {
        if (python(doc)) {
          this.dirty.add(doc)
          this.flush()
        }
      }),
      vscode.workspace.onDidCloseTextDocument(doc => {
        this.dirty.delete(doc)
        if (doc.languageId === 'python' && (doc.isDirty || !this.files.has(doc.uri.toString()) || doc.isUntitled)) {
          this.scheduleScan()
        }
      }),
      vscode.workspace.onDidChangeTextDocument(({document, contentChanges}) => {
        if (!python(document) || !contentChanges.length) return
        this.dirty.add(document)
        clearTimeout(this.editTimer)
        this.editTimer = setTimeout(() => this.flush(), 180)
      })
    )
  }

  private isOpen(key: string) {
    return vscode.workspace.textDocuments.some(d => python(d) && d.uri.toString() === key)
  }

  private async read(uri: vscode.Uri, version: number) {
    const key = uri.toString()
    if (this.isOpen(key)) return false
    try {
      const stat = await vscode.workspace.fs.stat(uri)
      const bytes = stat.size <= maxBytes ? await vscode.workspace.fs.readFile(uri) : undefined
      if (version !== this.generation || this.isOpen(key)) return false
      if (bytes) return this.update(uri, Buffer.from(bytes).toString('utf8'))
    } catch {
      if (version !== this.generation || this.isOpen(key)) return false
    }
    this.parsed.delete(key)
    this.skipped.add(key)
    return true
  }

  private async refreshChanged() {
    if (this.scanning) return // The scan drains pending changes when it finishes.
    const changed = [...this.pending.values()]
    this.pending.clear()
    const version = this.generation
    let dirty = false
    for (const uri of changed) {
      if (version !== this.generation) return
      dirty = await this.read(uri, version) || dirty
    }
    if (dirty && version === this.generation) this.rebuild()
  }

  private scheduleScan() {
    clearTimeout(this.scanTimer)
    this.scanTimer = setTimeout(() => void this.refresh(), 350)
  }

  private update(uri: vscode.Uri, text: string) {
    const key = uri.toString()
    const folder = vscode.workspace.getWorkspaceFolder(uri)
    const root = folder?.uri.toString() || uri.with({ path: uri.path.slice(0, uri.path.lastIndexOf('/') + 1) }).toString()
    const path = folder ? vscode.workspace.asRelativePath(uri, false) : uri.path.split('/').pop() || key
    const prev = this.parsed.get(key)
    if (prev && prev.text === text && prev.root === root) return false
    this.skipped.delete(key)
    try {
      if (Buffer.byteLength(text) <= maxBytes) {
        this.parsed.set(key, parse({ uri: key, path, root, text }))
        return true
      }
    } catch (err) {
      console.warn('CodeAtlas 无法分析文件', key, err)
    }
    this.parsed.delete(key)
    this.skipped.add(key)
    return true
  }

  private rebuild() {
    const ordered = [...this.parsed.values()].sort((a, b) => a.path.localeCompare(b.path))
    this.project = new Project(ordered)
    this.change.fire()
  }

  private flush() {
    let changed = false
    for (const doc of this.dirty) if (python(doc)) changed = this.update(doc.uri, doc.getText()) || changed
    this.dirty.clear()
    if (changed) this.rebuild()
  }

  ensure(doc: vscode.TextDocument) {
    if (!python(doc)) return
    if (!this.parsed.has(doc.uri.toString())) this.dirty.add(doc)
    if (this.dirty.size) this.flush()
  }

  async refresh() {
    clearTimeout(this.scanTimer)
    const version = ++this.generation
    this.scanning = true
    this.error = ''
    this.change.fire()
    try {
      for (const doc of vscode.workspace.textDocuments) if (python(doc)) this.dirty.add(doc)
      this.flush()
      const limit = vscode.workspace.getConfiguration('codeAtlas').get('maxFiles', 300)
      const found = await vscode.workspace.findFiles(pattern, excluded, limit + 1)
      if (version !== this.generation) return
      this.limited = found.length > limit
      const files = found.slice(0, limit)
      this.files = new Set(files.map(uri => uri.toString()))
      // Limit concurrent I/O and yield between batches so editing stays responsive.
      for (let i = 0; i < files.length; i += 8) {
        await Promise.all(files.slice(i, i + 8).map(uri => this.read(uri, version)))
        if (version !== this.generation) return
      }
      for (const key of [...this.parsed.keys(), ...this.skipped]) {
        if (!this.files.has(key) && !this.isOpen(key)) {
          this.parsed.delete(key)
          this.skipped.delete(key)
        }
      }
    } catch (err) {
      this.error = '扫描失败，请刷新重试'
      console.warn('CodeAtlas', err)
    } finally {
      if (version === this.generation) {
        this.scanning = false
        this.rebuild()
        if (this.pending.size) void this.refreshChanged()
      }
    }
  }

  status() {
    const incomplete = [...this.parsed.values()].filter(f => f.incomplete).length
    return [
      this.error, this.scanning && '正在分析…', this.limited && '已达文件上限',
      this.skipped.size && this.skipped.size + ' 个文件过大或无法读取',
      incomplete && incomplete + ' 个文件语法不完整'
    ].filter(Boolean).join(' · ')
  }

  dispose() {
    ++this.generation
    clearTimeout(this.changedTimer)
    clearTimeout(this.scanTimer)
    clearTimeout(this.editTimer)
    this.listeners.forEach(l => l.dispose())
  }
}
