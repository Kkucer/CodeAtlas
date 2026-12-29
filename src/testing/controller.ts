import type * as vscode from 'vscode'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, normalize } from 'node:path'
import type { Workspace } from '../workspace'
import { type Position, testable } from '../model'
import { boundaryPrompt, collectSuggestions, parseSuggestions } from './ai'
import { generate, maxCases, Sample, Target, targetOf } from './cases'
import { addSamples, confirmExpected, recordResult, saveSample, Suite, suiteFor } from './lab'
import { Report, runCase, testCode } from './runner'
import { TestSources } from './sources'

export const testingCommand = 'codeAtlas.testing'
interface Job { suite: Suite; cancel: AbortController; label: string; index?: number }
type Payload = { action: string; id: string; index?: number; revision?: number; item?: unknown; content?: string; line?: number; frame?: number }
type Message = { type: 'testing'; id: string; data?: unknown; error?: string; prompt?: string }

export class TestController implements vscode.Disposable {
  private readonly suites = new Map<string, Suite>()
  private readonly snapshots = new Map<string, string>()
  private readonly sources = new TestSources()
  private readonly resources: string
  private job?: Job

  constructor(private context: Pick<vscode.ExtensionContext, 'asAbsolutePath' | 'workspaceState'>,
    private workspace: Pick<Workspace, 'project'>, private api: typeof vscode,
    private post: (message: Message) => void, private jump: (pos: Position) => Promise<void>,
    private onResults?: (suite: Suite) => void) {
    this.resources = context.asAbsolutePath('resources')
  }

  dispose() { this.job?.cancel.abort() }

  refreshTrust() {
    for (const suite of this.suites.values()) {
      if (this.workspace.project.symbols.has(suite.target.id)) this.send(suite)
    }
  }

  private get(id: string) {
    const project = this.workspace.project
    const symbol = project.symbols.get(id)
    if (!symbol || !testable(symbol)) throw Error('请选择模块级函数或类方法。')
    const { version } = this.sources.scope(project, symbol.uri)
    let suite = this.suites.get(id)
    if (!suite) {
      const stored = this.context.workspaceState.get<Sample[]>('tests:' + id)
      suite = suiteFor(project, id, stored)
      this.suites.set(id, suite)
      if (this.suites.size > 20) {
        const key = [...this.suites.keys()].find(k => k !== id && k !== this.job?.suite.target.id)
        if (key) { this.suites.delete(key); this.snapshots.delete(key) }
      }
    } else if (this.snapshots.get(id) !== version) {
      if (this.job?.suite === suite) this.job.cancel.abort()
      suite.target = targetOf(project, symbol)
      suite.results = []
      suite.revision++
      suite.notice = '代码或依赖已更新，保留原用例。请检查参数和预期后重新运行。'
    }
    this.snapshots.set(id, version)
    return suite
  }

  private send(suite: Suite, error?: string, prompt?: string) {
    const { id, uri } = suite.target
    const file = this.workspace.project.files.get(uri)
    if (!file) return
    const trace: Record<string, string> = {}
    for (const result of suite.results) {
      for (const line of result?.trace || []) {
        const start = file.starts[line - 1]
        if (start !== undefined) trace[line] = file.text.slice(start, file.starts[line]).trim().slice(0, 200)
      }
    }
    const job = this.job?.suite === suite ? { label: this.job.label, index: this.job.index } : undefined
    this.post({
      type: 'testing', id, data: {
        ...suite, trace, job, trusted: this.api.workspace.isTrusted,
        runnable: this.api.Uri.parse(uri).scheme === 'file'
      }, error, prompt
    })
  }

  private async persist(suite: Suite) {
    suite.revision++
    await this.context.workspaceState.update('tests:' + suite.target.id, suite.samples)
    this.onResults?.(suite)
  }

  async handle(msg: Payload) {
    if (!msg || typeof msg.id !== 'string') return
    let suite: Suite | undefined
    try {
      suite = this.get(msg.id)
      if (msg.action === 'open') { this.send(suite); return }
      if (msg.action === 'stop') {
        if (this.job?.suite === suite) this.job.cancel.abort()
        return
      }
      if (msg.revision !== suite.revision) throw Error('用例已有变化，请重新操作。')
      const i = msg.index
      if (i !== undefined && (!Number.isSafeInteger(i) || i < 0 || i >= suite.samples.length)) throw Error('没有找到这个用例。')
      if (msg.action === 'line') return await this.reveal(suite, msg)
      if (msg.action === 'preview' || msg.action === 'save') return await this.export(suite, msg.action === 'save')
      if (this.job) throw Error('另一个任务还在运行，请稍候或先停止它。')
      suite.notice = undefined
      const symbol = this.workspace.project.symbols.get(msg.id)!
      switch (msg.action) {
        case 'more': addSamples(suite, generate(this.workspace.project, symbol, true)); break
        case 'edit': saveSample(suite, msg.item, i); break
        case 'delete':
          if (i === undefined) return
          suite.samples.splice(i, 1)
          suite.results.splice(i, 1)
          break
        case 'proposal': case 'actual':
          if (i === undefined) return
          confirmExpected(suite, i, msg.action)
          break
        case 'dismiss':
          if (i === undefined) return
          delete suite.samples[i].proposal
          delete suite.samples[i].proposalSource
          break
        case 'import':
          if (typeof msg.content !== 'string') return
          addSamples(suite, parseSuggestions(msg.content, suite.target, '导入')); break
        case 'generate':
          addSamples(suite, generate(this.workspace.project, symbol)); break
        case 'run': case 'reference': await this.run(suite, i, msg.action === 'reference'); return
        case 'ai': await this.ai(suite); return
        case 'prompt': this.send(suite, undefined, this.prompt(suite.target)); return
        default: return
      }
      await this.persist(suite)
      this.send(suite)
    } catch (e) {
      const error = e instanceof Error ? e.message : '测试操作失败。'
      if (suite) this.send(suite, error)
      else this.post({ type: 'testing', id: msg.id, error })
    }
  }

  async runById(id: string) {
    const suite = this.get(id)
    if (this.job) throw Error('测试任务正在运行。')
    await this.run(suite, undefined, false)
    return suite.results
  }

  private async reveal(suite: Suite, msg: Payload) {
    const report = suite.results[msg.index ?? -1]
    if (!report) return
    const frame = msg.frame === undefined ? undefined : report.frames?.[msg.frame]
    const line = frame?.line ?? msg.line
    if (!line || !Number.isSafeInteger(line) || !frame && !report.trace?.includes(line)) return
    const file = this.workspace.project.files.get(frame?.uri || suite.target.uri)
    if (!file || line < 1 || line > file.starts.length) return
    const start = file.starts[line - 1]
    const text = file.text.slice(start, file.starts[line]).trimEnd()
    if (frame && (!frame.uri || frame.code && frame.code !== text.trim().slice(0, 240))) {
      throw Error('源码与运行时不同，请先重新运行。')
    }
    return this.jump({ uri: file.uri, line, from: start + (text.match(/^\s*/)?.[0].length || 0), to: start + text.length })
  }

  private async export(suite: Suite, save: boolean) {
    const uri = this.api.Uri.parse(suite.target.uri)
    if (uri.scheme !== 'file') throw Error('请先将待测文件保存到本地。')
    const name = ['test', basename(uri.fsPath, '.py'), suite.target.owner, suite.target.name].filter(Boolean).join('_')
    const suggested = this.api.Uri.file(join(dirname(uri.fsPath), name + '.py'))
    const dest = save ? await this.api.window.showSaveDialog({ defaultUri: suggested, saveLabel: '保存测试代码', filters: { Python: ['py'] } }) : suggested
    if (!dest) return
    if (dest.scheme !== 'file') throw Error('请选择本地文件。')
    const support = await readFile(join(this.resources, 'support.py'), 'utf8')
    const content = testCode(suite.target, suite.samples, uri.fsPath, dest.fsPath, support)
    if (save) {
      try { await writeFile(dest.fsPath, content, { flag: 'wx', encoding: 'utf8' }) }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw Error('文件已存在。请使用新文件名，避免覆盖已有测试。')
        throw e
      }
    }
    const doc = save ? await this.api.workspace.openTextDocument(dest) :
      await this.api.workspace.openTextDocument({ language: 'python', content })
    await this.api.window.showTextDocument(doc, { preview: true })
  }

  private checkTrust() {
    if (!this.api.workspace.isTrusted) throw Error('请在受信任的工作区使用此功能。')
  }

  private async ready(target: Target) {
    this.checkTrust()
    const uri = this.api.Uri.parse(target.uri)
    if (uri.scheme !== 'file') throw Error('运行前请先保存为本地 Python 文件。')
    const scope = this.sources.scope(this.workspace.project, target.uri)
    const doc = this.api.workspace.textDocuments.find(d => d.isDirty && scope.files.has(d.uri.toString()))
    if (doc) {
      const path = this.workspace.project.files.get(doc.uri.toString())?.path || target.path
      throw Error('请先保存 ' + path + '。运行器使用磁盘中的代码。')
    }
    const source = await readFile(uri.fsPath, 'utf8')
    if (source.replace(/^\uFEFF/, '') !== this.workspace.project.files.get(target.uri)?.text.replace(/^\uFEFF/, '')) {
      throw Error('磁盘上的代码已更新，请刷新后重试。')
    }
    return { uri, version: scope.version }
  }

  private resolveFrames(report: Report) {
    if (!report.frames) return
    const paths = new Map([...this.workspace.project.files.values()].map(f => [normalize(this.api.Uri.parse(f.uri).fsPath), f]))
    report.frames = report.frames.map(frame => {
      const f = paths.get(normalize(frame.file))
      return { ...frame, uri: f?.uri, file: f?.path || basename(frame.file) }
    })
  }

  private async chooseReference(suite: Suite) {
    const candidates = [...this.workspace.project.symbols.values()].filter(s => testable(s) &&
      s.parent?.kind === 'module' && s.id !== suite.target.id)
    if (!candidates.length) throw Error('请先在项目中提供一个接收相同参数的参考函数。')
    const selected = await this.api.window.showQuickPick(candidates.map(s => ({
      label: s.name, description: this.workspace.project.files.get(s.uri)?.path, detail: s.signature, id: s.id
    })), { placeHolder: '选择可信参考函数。将执行相同参数，仅填充缺少的预期。' })
    if (!selected) return
    const symbol = this.workspace.project.symbols.get(selected.id)
    if (!symbol) throw Error('参考函数已经发生变化。')
    return targetOf(this.workspace.project, symbol)
  }

  private async run(suite: Suite, index?: number, reference = false) {
    this.checkTrust()
    if (!suite.samples.length) throw Error('请先添加测试用例。')
    const job: Job = { suite, cancel: new AbortController(), label: reference ? '参考计算中' : '运行中' }
    this.job = job
    const before = suite.revision
    let count = 0
    try {
      const target = reference ? await this.chooseReference(suite) : suite.target
      if (!target) return
      const { uri, version } = await this.ready(target)
      const folder = this.api.workspace.getWorkspaceFolder(uri)
      const cwd = folder?.uri.fsPath || dirname(uri.fsPath)
      const cfg = this.api.workspace.getConfiguration('codeAtlas', uri)
      const interpreter = cfg.get<string>('pythonPath')?.trim()
      const venv = join(cwd, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
      const python = interpreter || (existsSync(venv) ? venv : process.platform === 'win32' ? 'python' : 'python3')
      const timeout = cfg.get('testTimeout', 5000)
      if (index === undefined && !reference) suite.results = []
      for (let i = 0; i < suite.samples.length; i++) {
        if (job.cancel.signal.aborted || suite.revision !== before) break
        if (index !== undefined && index !== i || reference && suite.samples[i].expected) continue
        job.index = i
        this.send(suite)
        const report = await runCase(target, suite.samples[i], {
          file: uri.fsPath, python, resources: this.resources, timeout, cwd, signal: job.cancel.signal,
          showLocals: !reference && cfg.get('testShowLocals', true)
        })
        if (job.cancel.signal.aborted || suite.revision !== before) break
        if (version !== this.sources.scope(this.workspace.project, target.uri).version) {
          if (!reference) suite.results = []
          throw Error('运行期间源代码或依赖已更改，请重新运行。')
        }
        this.resolveFrames(report)
        recordResult(suite, i, report, reference)
        count++
        if (report.phase === 'import' || report.problem?.includes('无法启动')) break
      }
      if (suite.revision !== before) return
      if (!reference && count) this.onResults?.(suite)
      if (job.cancel.signal.aborted) suite.notice = '已停止，保留已完成的结果。'
      else if (reference) suite.notice = '参考函数 ' + target.name + ' 已补充 ' + count + ' 条预期。'
    } finally {
      try {
        if (reference && count) await this.persist(suite)
      } finally {
        this.job = undefined
        this.send(suite)
      }
    }
  }

  private prompt(target: Target) {
    const symbol = this.workspace.project.symbols.get(target.id)!
    const source = this.workspace.project.files.get(symbol.uri)!.text.slice(symbol.bounds.from, symbol.bounds.to)
    return boundaryPrompt(target, source)
  }

  private async ai(suite: Suite) {
    this.checkTrust()
    if (suite.samples.length >= maxCases) throw Error('本组用例已满。')
    const job: Job = { suite, cancel: new AbortController(), label: 'AI 正在补充边界用例' }
    this.job = job
    const token = new this.api.CancellationTokenSource()
    job.cancel.signal.addEventListener('abort', () => token.cancel(), { once: true })
    let prompt: string | undefined
    try {
      const models = await this.api.lm?.selectChatModels?.() || []
      if (!models.length) {
        suite.notice = '没有可用的 VS Code 模型。可导入 AI 返回的 JSON，或使用本地边界生成。'
        prompt = this.prompt(suite.target)
        return
      }
      const selected = await this.api.window.showQuickPick(models.map(model => ({ label: model.name, description: model.vendor, model })),
        { placeHolder: '选择模型并发送当前函数源码（最多 6000 字符）与构造签名，不发送测试结果。' })
      if (!selected || token.token.isCancellationRequested) return
      this.send(suite)
      const response = await selected.model.sendRequest([this.api.LanguageModelChatMessage.User(this.prompt(suite.target))],
        { justification: '为选中的 Python 函数生成边界测试数据。' }, token.token)
      const items = await collectSuggestions(response.text, suite.target, () => token.token.isCancellationRequested)
      if (!token.token.isCancellationRequested) {
        addSamples(suite, items)
        await this.persist(suite)
      }
    } catch (e) {
      if (!token.token.isCancellationRequested) throw e
    } finally {
      token.dispose()
      this.job = undefined
      if (job.cancel.signal.aborted) suite.notice = '已取消 AI 请求。'
      this.send(suite, undefined, prompt)
    }
  }
}
