import { createHash } from 'node:crypto'
import { summarize } from '../architecture'
import type { Parsed, SymbolInfo } from '../model'
import type { Project } from '../project'
import type { Suite } from '../testing/lab'
import { TestSources } from '../testing/sources'
import { exercise } from './exercise'
import { facts, qualified } from './facts'
import { Activity, Place, symbolPlace } from './location'
import type { Readme } from './readme'

export interface Item { text: string; detail?: string; at?: Place }
export interface Notes { goal: string; requirements: string; issues: string; next: string }
export const emptyNotes = (): Notes => ({ goal: '', requirements: '', issues: '', next: '' })
export interface TestSignal {
  id: string
  stamp: string
  passed: number
  failed: number
  total: number
}
export interface Snapshot {
  time: number
  resume?: Place
  edits: Activity[]
  goals: Item[]
  requirements: Item[]
  architecture: Item[]
  variables: Item[]
  completed: Item[]
  written: Item[]
  pending: Item[]
  issues: Item[]
  next: Item[]
  scan: string
}
export interface RecordInput {
  time: number
  resume?: Place
  edits: Activity[]
  notes: Notes
  readmes: Readme[]
  diagnostics: Item[]
  tests: TestSignal[]
  scan: string
}

const stamps = new WeakMap<Parsed, string>()
const sources = new TestSources()
function fileStamp(file: Parsed) {
  let stamp = stamps.get(file)
  if (!stamp) {
    stamp = createHash('sha256').update(file.uri).update('\0').update(file.text).digest('hex')
    stamps.set(file, stamp)
  }
  return stamp
}
function stamp(project: Project, uri: string) {
  const files = [...sources.scope(project, uri).files].sort()
  return createHash('sha256').update(files.map(k => fileStamp(project.files.get(k)!)).join('')).digest('hex')
}

// Retain only counts and a version check. Never persist test inputs, outputs or trace data.
export function signal(project: Project, suite: Suite): TestSignal | undefined {
  if (!project.symbols.has(suite.target.id) || !suite.results.some(Boolean)) return
  return {
    id: suite.target.id, stamp: stamp(project, suite.target.uri),
    passed: suite.results.filter(r => r?.status === 'pass').length,
    failed: suite.results.filter(r => r?.status === 'fail' || r?.status === 'error').length,
    total: suite.samples.length
  }
}
function manual(value: string): Item[] {
  return value.split('\n').map(t => t.trim()).filter(Boolean).slice(0, 10).map(text => ({ text: text.slice(0, 240), detail: '手动补充' }))
}
function add(list: Item[], item: Item, max = 12) {
  if (list.length < max && !list.some(n => n.text === item.text && n.at?.uri === item.at?.uri && n.at?.line === item.at?.line)) list.push(item)
}
function varScore(project: Project, s: SymbolInfo) {
  if (s.kind !== 'field' && s.kind !== 'variable' && s.kind !== 'parameter') return 0
  if (['self', 'cls', '_'].includes(s.name)) return 0
  const structured = /\b(?:list|dict|tuple|set|deque|Queue|Mapping|Sequence|List|Tuple|Dict|Set)\b/.test(s.annotation || s.expression?.type || '')
  const points = (s.kind === 'field' ? 9 : s.parent?.kind === 'module' ? 6 : 0) + (structured ? 6 : 0)
  const uses = project.references.get(s.id)?.length || 0
  return (points || uses >= 5) ? points + Math.min(uses, 8) : 0
}

export function snapshot(project: Project, input: RecordInput): Snapshot {
  const { time, resume, edits, notes, scan } = input
  const result: Snapshot = {
    time, resume, edits, scan,
    goals: manual(notes.goal), requirements: manual(notes.requirements), architecture: [], variables: [],
    completed: [], written: [], pending: [], issues: manual(notes.issues), next: manual(notes.next)
  }
  const files = [...project.files.values()].sort((a, b) => Number(b.uri === resume?.uri) - Number(a.uri === resume?.uri))
  const overview = summarize(project)
  result.architecture.push({ text: overview.description })
  if (overview.path.length > 1) result.architecture.push({ text: overview.path.map(n => n.name).join(' → '), detail: '一条调用路径' })
  for (const mod of overview.modules) {
    const file = project.files.get(mod.id)!
    add(result.architecture, { text: mod.name, detail: mod.text, at: symbolPlace(file, file.module) })
  }
  for (const doc of input.readmes) {
    for (const key of ['goals', 'requirements', 'done', 'todo'] as const) {
      const target = key === 'done' ? result.completed : key === 'todo' ? result.pending : result[key]
      for (const text of doc[key]) add(target, { text, detail: 'README' })
    }
  }
  for (const diag of input.diagnostics) add(result.issues, diag)
  const verified = new Set<string>()
  for (const test of input.tests) {
    const s = project.symbols.get(test.id)
    if (!s || stamp(project, s.uri) !== test.stamp) continue
    const at = symbolPlace(project.files.get(s.uri)!, s)
    if (test.failed) add(result.issues, { text: qualified(s) + ' 有 ' + test.failed + ' 条测试未通过', at, detail: 'CodeAtlas 测试' })
    else if (test.passed && test.passed === test.total) {
      verified.add(s.id)
      add(result.completed, { text: qualified(s), detail: '已通过现有 ' + test.total + ' 条测试', at })
    }
  }
  const variables: { file: Parsed; s: SymbolInfo; score: number }[] = []
  for (const file of files) {
    const { uri, path } = file
    const info = facts(file)
    const task = exercise(file)
    const place = (line: number): Place => ({ uri, path, line, column: 0 })
    if (task) {
      add(result.goals, { text: task.goal, at: place(task.line), detail: '题目要求' }, 4)
      for (const text of task.rules) add(result.requirements, { text, at: place(1), detail: path }, 16)
      for (const part of task.parts) add(result.requirements, { text: part.name + '　' + part.description, at: place(part.line), detail: '接口要求' }, 16)
    }
    if (info.errorLine) add(result.issues, { text: path + ' 有未解析的语法', at: place(info.errorLine), detail: '静态分析' })
    for (const m of info.markers) add(m.kind === 'todo' ? result.pending : result.issues, { text: m.text, at: place(m.line), detail: m.kind === 'todo' ? '待办注释' : '问题注释' })
    for (const feature of info.features) {
      const s = feature.symbol
      if (feature.state === 'contract') continue
      const text = qualified(s)
      if (feature.state === 'written') {
        if (!verified.has(s.id) && result.written.length < 15) add(result.written, { text, at: symbolPlace(file, s) }, 15)
      } else add(result.pending, { text, detail: feature.reason, at: place(feature.line) })
      for (const line of feature.emptyReturns.slice(0, 3)) add(result.issues, {
        text: text + ' 这条路径返回 None，需核对返回类型 ' + s.annotation, at: place(line), detail: '待核对'
      })
    }
    for (const s of file.symbols) {
      const score = varScore(project, s)
      if (score > 0) variables.push({ file, s, score: score + (s.uri === resume?.uri ? 3 : 0) })
    }
  }
  if (!result.goals.length) {
    const source = files.find(f => f.module.doc)
    if (source) result.goals.push({ text: source.module.doc!.split('\n')[0].slice(0, 160), detail: '模块说明', at: symbolPlace(source, source.module) })
  }
  for (const { file, s } of variables.sort((a, b) => b.score - a.score).slice(0, 10)) {
    const uses = project.references.get(s.id)?.length || 0
    const category = s.kind === 'field' ? '属性' : s.kind === 'parameter' ? '参数' : s.parent?.kind === 'module' ? '模块变量' : '局部变量'
    add(result.variables, { text: qualified(s), detail: [category, project.type(s), uses + ' 处引用'].filter(Boolean).join(' · '), at: symbolPlace(file, s) })
  }
  const problem = result.issues[0]
  const todo = result.pending.find(item => item.at?.uri === resume?.uri && item.text === resume?.name) || result.pending[0]
  if (problem) add(result.next, { text: problem.detail === '待核对' ? problem.text + '。' : '先处理「' + problem.text + '」', at: problem.at }, 3)
  if (todo) add(result.next, { text: '继续完成「' + todo.text + '」', at: todo.at }, 3)
  const next = result.written.find(n => n.at?.name === resume?.name && n.at?.uri === resume?.uri) ||
    (!todo && !problem && result.written.find(n => !n.text.includes('__')))
  if (next) add(result.next, { text: '为 ' + next.text + ' 检查正常输入和边界情况。', at: next.at }, 3)
  if (!result.next.length && result.goals.length === 0) add(result.next, { text: '补充项目目标和验收条件，方便下次继续。' })
  if (!result.next.length && resume) add(result.next, { text: '从上次工作位置继续，核对最近的改动是否符合需求。', at: resume })
  return result
}

export function recap(s: Snapshot) {
  const where = s.resume
  const first = where ? '上次停在 ' + where.path + ' 第 ' + where.line + ' 行' + (where.name ? '（' + where.name + '）' : '') : '上次的开发记录'
  const next = s.next[0]?.text
  const change = s.edits[0]?.at
  const edited = change && change.name && change.name !== where?.name ? '最近修改了 ' + change.name + '。' : ''
  return first + '。' + edited + (next ? next.slice(0, 88) : '')
}
