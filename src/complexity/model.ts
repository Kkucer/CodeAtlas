import type { SyntaxNode as Node } from '@lezer/common'
import { lineAt, type Parsed, type Position, type SymbolInfo } from '../model'
import type { Project } from '../project'
import { constant, join, notation, one, type Order, product, Scales, type Dimension } from './orders'

export type Metric = 'time' | 'space'
export interface Summary {
  id: string
  name: string
  file: string
  line: number
  time: string
  space: string
  dimensions: Dimension[]
}
export interface Step {
  title: string
  reason: string
  equation?: string
  code: string
  position: Position
}
export interface Explanation {
  metric: Metric
  steps: Step[]
  conclusion: string
  truncated: boolean
}
export interface Report { summary: Summary; explanation?: Explanation }

// 'size' is a length, 'bound' is a numeric upper bound. 'owned' accounts for new
// storage retained by assigning or appending this value, not its input storage.
export type Kind = 'scalar' | 'list' | 'string' | 'tuple' | 'dict' | 'set' | 'iterator' | 'unknown'
export interface Shape {
  kind: Kind
  label?: string
  size?: Order
  bound?: Order
  owned?: Order
  depth?: number
  item?: Shape
  items?: Shape[]
  literal?: number
  halfOf?: string
  lazyTime?: Order
  lazySpace?: Order
  explainItems?: () => void
}
export const scalar = (bound: Order = one): Shape => ({ kind: 'scalar', bound })
export type Env = Map<string, Shape>
export interface Work { time: Order; space: Order; value: Shape }

export const work = (time: Order = one, space: Order = one, value: Shape = scalar()): Work => ({ time, space, value })
export function sequence(...items: Work[]): Work {
  return work(join(...items.map(x => x.time)), join(...items.map(x => x.space)))
}
export function valueWork(value: Shape, ...items: Work[]): Work {
  return { ...sequence(...items), value }
}

export function typed(label: string, annotation = ''): Shape {
  const type = annotation.replace(/['"]/g, '').replace(/\btyping\./g, '').toLowerCase()
  let kind: Kind = 'unknown'
  if (/^(?:str|bytes)\b/.test(type)) kind = 'string'
  else if (/^(?:dict|mapping|counter)\b/.test(type)) kind = 'dict'
  else if (/^(?:frozen)?set\b/.test(type)) kind = 'set'
  else if (/^(?:list|sequence|deque)\b/.test(type)) kind = 'list'
  else if (/^tuple\b/.test(type)) kind = 'tuple'
  else if (/^(int|bool|float|complex)\b/.test(type)) kind = 'scalar'
  return { kind, label, depth: 0 }
}

export class BudgetExceeded extends Error { }
export class Context {
  readonly scales: Scales
  readonly steps: Step[] = []
  readonly stack: string[] = []
  truncated = false
  private seen = new Set<string>()
  private remaining = 18000
  private relevant: Order[] = []
  private delayed?: Array<() => void>

  constructor(readonly project: Project, root: SymbolInfo, readonly metric?: Metric) {
    this.scales = new Scales(root.children.filter(p => p.kind === 'parameter').map(p => p.name))
  }

  visit() {
    if (--this.remaining < 0 || this.stack.length > 10) throw new BudgetExceeded()
  }

  private dimension(shape: Shape, kind: 'size' | 'number'): Order {
    if (!shape.label) return null
    return this.scales.get(shape.label, kind)
  }
  size(shape: Shape): Order {
    if (shape.size !== undefined) return shape.size
    if (shape.kind === 'scalar') return null
    return this.dimension(shape, 'size')
  }
  bound(shape: Shape): Order {
    if (shape.bound !== undefined) return shape.bound
    return this.dimension(shape, 'number')
  }
  item(value: Shape): Shape {
    if (value.item) return { ...value.item, owned: one }
    if (value.kind === 'string') return { kind: 'string', size: one }
    return value.label ? { kind: 'unknown', label: value.label + '[*]' } : scalar()
  }

  dimensions(time: Order, space: Order) {
    return this.scales.list(time, space, ...this.relevant)
  }

  // Creating an iterator must not explain the cost of traversing it unless it is consumed.
  defer<T>(run: () => T) {
    const outer = this.delayed
    const tasks: Array<() => void> = []
    this.delayed = tasks
    try {
      const value = run()
      return { value, explainItems: () => tasks.forEach(emit => emit()) }
    } finally { this.delayed = outer }
  }

  note(metric: Metric, file: Parsed, node: Node, orders: Order[], build: () => [string, string, string?]) {
    if (metric !== this.metric) return
    if (this.delayed) {
      if (this.delayed.length < 33) this.delayed.push(() => this.note(metric, file, node, orders, build))
      return
    }
    const key = file.uri + '#' + node.from + '-' + node.to
    const [title, reason, equation] = build()
    if (this.seen.has(key + title)) return
    if (this.steps.length >= 32) { this.truncated = true; return }
    this.seen.add(key + title)
    this.relevant.push(...orders)
    const focus = node.name === 'for' && node.parent ? node.parent : node
    const line = lineAt(file.starts, focus.from)
    const end = Math.min(focus.to, file.starts[line] ?? focus.to)
    const raw = file.text.slice(focus.from, end).trimEnd()
    this.steps.push({
      title, reason, equation, code: raw.length > 136 ? raw.slice(0, 135) + '…' : raw,
      position: { uri: file.uri, line, from: focus.from, to: focus.from + raw.length }
    })
  }
}

export interface Scope {
  ctx: Context
  file: Parsed
  symbol: SymbolInfo
  env: Env
  loops: Order[]
  text(node?: Node | null): string
  note(metric: Metric, node: Node, orders: Order[], build: () => [string, string, string?]): void
  unknown(node: Node, reason: string): Work
  evaluate(node: Node): Work
  invoke(node: Node, symbol: SymbolInfo, args: Shape[], keywords: Map<string, Shape>): Work
}

export function totals(scope: Scope, node: Node, costs: Work[], branch = false) {
  const result = sequence(...costs)
  const metric = scope.ctx.metric
  if (!metric) return result
  const parts = costs.map(c => c[metric]).filter(v => !constant(v))
  if (parts.length > 1 && parts.every(Boolean)) {
    const peak = metric === 'space'
    const max = branch || peak
    scope.note(metric, node, [result[metric]], () => [
      peak ? '合并空间峰值' : branch ? '选择开销最大的分支' : '合并顺序执行的开销',
      peak ? '这里取随输入增长最快的存储量。固定个数的同阶对象不改变数量级。' :
        branch ? '互斥分支只会走其中一条，按开销较大的一条估算。' : '依次执行的步骤相加，忽略常数倍和被高阶项覆盖的项。独立规模分别保留。',
      (max ? 'max(' : '') + parts.slice(0, 5).map(x => notation(x)).join(max ? ', ' : ' + ') + (parts.length > 5 ? ' …' : '') + (max ? ')' : '') + ' → ' + notation(result[metric])
    ])
  }
  return result
}

export function iteration(scope: Scope, node: Node, count: Order, body: Work, reason: string): Work {
  const time = product(count, body.time)
  scope.note('time', node, [count, body.time], () => [
    count ? '计算循环次数' : '循环次数未知', reason,
    count && body.time ? notation(count) + ' × ' + notation(body.time) + ' → ' + notation(time) : undefined
  ])
  if (!scope.loops.length && body.space && node.name !== 'for') {
    scope.note('space', node, [body.space], () => constant(body.space) ?
      ['循环复用固定空间', '每轮只需要当前元素、计数器等固定数量的值。下一轮可以复用这些位置，循环次数不会增加峰值空间。', notation(body.space)] :
      ['合并循环的峰值空间', '各轮复用的临时空间只看单轮峰值。跨轮保留的元素已按累计数量计入，无需再乘一次循环次数。', notation(body.space)])
  }
  return work(time, body.space)
}
