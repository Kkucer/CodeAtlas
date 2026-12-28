import type { SyntaxNode as Node } from '@lezer/common'
import type { SymbolInfo } from '../model'
import { children } from '../parse'
import type { Project } from '../project'
import { growth } from './calls'
import { expression, retained } from './expressions'
import { accountForGrowth, bindIteration, whileBound } from './loops'
import {
  BudgetExceeded, Context, type Env, iteration, type Metric, type Report, scalar, type Scope,
  sequence, type Shape, totals, typed, type Work, work
} from './model'
import { constant, join, notation, one, type Order, product } from './orders'
import { closeRecursion, type Recurrence, recursiveCall } from './recursion'
import { bodyParts, declaration, grouped, hasSyntaxError } from './syntax'

export function qualifiedName(s: SymbolInfo) {
  const parts = [s.name]
  for (let owner = s.parent; owner && owner.kind !== 'module'; owner = owner.parent) parts.unshift(owner.name)
  return parts.join('.')
}

function duplicate(env: Env): Env {
  const seen = new Map<Shape, Shape>()
  return new Map([...env].map(([name, value]) => {
    if (!seen.has(value)) seen.set(value, { ...value })
    return [name, seen.get(value)!]
  }))
}

function merged(a: Shape, b: Shape): Shape {
  if (a === b) return a
  const combine = (x?: Order, y?: Order) => x === undefined ? y : y === undefined ? x : join(x, y)
  return {
    ...a, kind: a.kind === b.kind ? a.kind : 'unknown', size: combine(a.size, b.size), bound: combine(a.bound, b.bound),
    owned: combine(a.owned, b.owned), literal: a.literal === b.literal ? a.literal : undefined
  }
}

class Frame implements Scope {
  readonly file
  env: Env = new Map()
  loops: Order[] = []
  private sites: Recurrence[] = []
  private branch = false
  private result?: Shape
  private produced?: Order

  constructor(readonly ctx: Context, readonly symbol: SymbolInfo, args: Shape[] = [], kw = new Map<string, Shape>()) {
    this.file = ctx.project.files.get(symbol.uri)!
    const params = symbol.children.filter(c => c.kind === 'parameter')
    let i = 0
    for (const p of params) {
      const implicit = p === params[0] && symbol.parent?.kind === 'class' && symbol.binding !== 'static'
      const actual = implicit ? undefined : kw.get(p.name) ?? args[i++]
      const local = typed(p.name, p.annotation)
      this.env.set(p.name, actual ? { ...actual, depth: 0, owned: one, kind: actual.kind === 'unknown' ? local.kind : actual.kind } : local)
    }
  }

  text(n?: Node | null) { return n ? this.file.text.slice(n.from, n.to) : '' }
  note(metric: Metric, n: Node, orders: Order[], build: () => [string, string, string?]) {
    this.ctx.note(metric, this.file, n, orders, build)
  }

  unknown(n: Node, reason: string): Work {
    for (const metric of ['time', 'space'] as const) this.note(metric, n, [], () => ['缺少可判断的上界', reason])
    return work(null, null, { kind: 'unknown', size: null, bound: null, owned: null })
  }

  evaluate(n: Node): Work {
    this.ctx.visit()
    if (n.name === 'ConditionalExpression') this.branch = true
    return expression(this, n)
  }

  invoke(node: Node, fn: SymbolInfo, args: Shape[], kw: Map<string, Shape>): Work {
    if (fn.id === this.symbol.id) {
      this.sites.push(recursiveCall(this, node))
      return work()
    }
    if (this.ctx.stack.includes(fn.id)) return this.unknown(node, '多个函数相互递归，当前无法从调用环求出上界。')
    const frame = new Frame(this.ctx, fn, args, kw)
    if (fn.generator) {
      const { value: sub, explainItems } = this.ctx.defer(() => frame.run())
      this.note('time', node, [], () => ['创建生成器', '调用生成器函数时只创建迭代对象，完整遍历的开销由消费它的代码承担。', notation(one)])
      return work(one, one, { ...sub.value, kind: 'iterator', lazyTime: sub.time, lazySpace: sub.space, explainItems })
    }
    const sub = frame.run()
    const metric = this.ctx.metric
    if (metric) this.note(metric, node, [sub[metric]], () => [
      '计入 ' + qualifiedName(fn) + ' 的开销', '沿项目内的调用关系，使用本次传入的参数规模推算被调用函数。这里给出一次调用的开销。', notation(sub[metric])
    ])
    return { ...sub, value: { ...sub.value, depth: this.loops.length } }
  }

  run(): Work {
    this.ctx.visit()
    const node = declaration(this.file, this.symbol)
    if (!node) return this.unknown(this.file.tree.resolveInner(this.symbol.from, 1), '尚未找到完整的函数体。')
    if (hasSyntaxError(node)) return this.unknown(node, '函数存在未完成的语法，请补全后再分析。')
    this.ctx.stack.push(this.symbol.id)
    try {
      const lambda = node.name === 'LambdaExpression'
      const body = lambda ? node.lastChild : node.getChild('Body')
      if (!body) return this.unknown(node, '请补全函数体。')
      const cost = lambda ? this.evaluate(body) : this.block(body)
      if (this.result) cost.value = this.result
      if (this.symbol.generator) cost.value = { kind: 'iterator', item: this.result, size: this.produced ?? one }
      const decorators = (node.parent?.getChildren('Decorator') || []).map(n => this.text(n).replace(/\s/g, ''))
      return closeRecursion(this, cost, this.sites, this.branch, decorators)
    } finally { this.ctx.stack.pop() }
  }

  private block(body: Node): Work {
    const costs: Work[] = []
    for (const n of bodyParts(body)) {
      this.ctx.visit()
      costs.push(this.statement(n))
      if (['ReturnStatement', 'RaiseStatement', 'BreakStatement', 'ContinueStatement'].includes(n.name)) break
    }
    return totals(this, body.parent ?? body, costs)
  }

  private statement(n: Node): Work {
    const parts = children(n)
    switch (n.name) {
      case 'IfStatement': case 'TryStatement': case 'MatchStatement': return this.alternatives(n)
      case 'ForStatement': case 'WhileStatement': return this.loop(n)
      case 'AssignStatement': case 'UpdateStatement': return this.assignment(n, parts)
      case 'FunctionDefinition': case 'ClassDefinition': case 'DecoratedStatement':
      case 'ScopeStatement': case 'PassStatement': case 'BreakStatement': case 'ContinueStatement': return work()
      case 'ReturnStatement': case 'YieldStatement': {
        const items = parts.slice(1).filter(x => ![',', 'from'].includes(x.name)).map(x => this.evaluate(x))
        const result = items.length === 1 ? items[0].value : items.length ? {
          kind: 'tuple' as const, items: items.map(i => i.value), owned: join(...items.map(i => retained(i.value))), size: one
        } : scalar()
        this.result = this.result ? merged(this.result, result) : result
        if (n.name === 'YieldStatement') {
          const count = n.getChild('from') ? this.ctx.size(result) : one
          this.produced = join(this.produced ?? one, product(...this.loops, count))
          this.note('space', n, [], () => ['按需产生结果', '生成器暂停在当前迭代位置。调用者若另外收集所有结果，其容器不属于本函数的峰值。'])
          if (n.getChild('from')) items.push(work(count, one))
        }
        return sequence(...items)
      }
      case 'ImportStatement': return this.unknown(n, '函数体内的导入可能执行其他模块中的代码。')
      default:
        return sequence(...parts.map(x => x.name === 'Body' ? this.block(x) : this.evaluate(x)))
    }
  }

  private alternatives(n: Node): Work {
    if (n.name === 'IfStatement') this.branch = true
    const parts = children(n)
    const cases = parts.flatMap(p => p.name === 'MatchBody' ? children(p).filter(c => c.name === 'MatchClause') : [p])
    const tests = cases.filter(p => p.name !== 'Body' && p.name !== 'MatchClause' && p.firstChild).map(p => this.evaluate(p))
    const bodies = cases.map(p => p.name === 'MatchClause' ? p.getChild('Body') : p).filter((p): p is Node => p?.name === 'Body')
    const outer = this.env
    const branches: Work[] = []
    const states: Env[] = []
    for (const body of bodies) {
      this.env = duplicate(outer)
      branches.push(this.block(body))
      states.push(this.env)
    }
    this.env = outer
    for (const state of states) for (const [name, v] of state) {
      const existing = this.env.get(name)
      this.env.set(name, existing ? merged(existing, v) : v)
    }
    return sequence(...tests, totals(this, n, branches, n.name !== 'TryStatement'))
  }

  private loop(node: Node): Work {
    const parts = children(node)
    const body = node.getChild('Body')
    if (!body) return this.unknown(node, '循环缺少主体。')
    const forLoop = node.name === 'ForStatement'
    const inside = parts.findIndex(p => p.name === (forLoop ? 'in' : 'while'))
    const sourceNode = parts[inside + 1]
    if (!sourceNode || inside < 0) return this.unknown(node, '循环范围不明确。')
    const source = this.evaluate(sourceNode)
    const direct = bodyParts(body).some(p => ['BreakStatement', 'ReturnStatement', 'RaiseStatement'].includes(p.name))
    const countInfo = forLoop ? undefined : whileBound(this, sourceNode, body)
    const count = direct ? one : countInfo ? countInfo.count : this.ctx.size(source.value)
    if (forLoop) {
      source.value.explainItems?.()
      bindIteration(this, parts.slice(0, inside), source.value)
    }
    this.loops.push(count)
    if (countInfo?.counter) this.env.set(countInfo.counter, scalar(countInfo.extent))
    accountForGrowth(this, body)
    const bodyWork = this.block(body)
    this.loops.pop()
    const perRound = forLoop ? bodyWork : sequence(source, bodyWork)
    const reason = () => direct ? '循环体第一轮就会退出。' : countInfo ? countInfo.describe() :
      !count ? '无法推断迭代对象的长度。' : constant(count) ? '循环范围与输入规模无关，固定次数按常量处理。' :
        '最多遍历 ' + notation(count, false) + ' 次，将迭代次数与每一轮的工作量相乘。'
    const rounds = iteration(this, node, count, perRound, this.ctx.metric === 'time' ? reason() : '')
    const extra = forLoop ? work(source.value.lazyTime, source.value.lazySpace) : work()
    const otherwise = node.getChildren('Body')[1]
    return sequence(source, extra, rounds, otherwise ? this.block(otherwise) : work())
  }

  private assignment(n: Node, parts: Node[]): Work {
    const operator = parts.findIndex(p => ['AssignOp', 'UpdateOp'].includes(p.name))
    if (operator < 0 || !parts[operator + 1]) return work()
    const update = n.name === 'UpdateStatement'
    const targetNodes = parts.slice(0, operator)
    const lhs = targetNodes[0].name === 'TupleExpression' ? children(targetNodes[0]).slice(1, -1) : targetNodes
    const targets = grouped(lhs).map(g => g[0])
    const rhs = parts.slice(operator + 1)
    const args = grouped(rhs).map(group => this.evaluate(group.at(-1)!))
    const values = args.length === 1 && targets.length > 1 ? args[0].value.items : args.map(a => a.value)
    const changes: Work[] = []
    targets.forEach((target, i) => {
      const label = this.text(target)
      const previous = this.env.get(label)
      const value = values?.[i] ?? { kind: 'unknown', label }
      if (target.name === 'MemberExpression' && target.getChild('Subscript') && target.firstChild) {
        const owner = this.evaluate(target.firstChild)
        changes.push(owner, this.evaluate(target.getChild('Subscript')!))
        if (owner.value.kind === 'dict') changes.push(work(one, growth(this, n, owner.value, one, retained(value))))
        return
      }
      if (update && previous) {
        const plus = this.text(parts[operator]) === '+='
        if (plus && previous.kind === 'list') {
          const size = this.ctx.size(value)
          changes.push(work(size, growth(this, n, previous, size)))
        } else if (plus && ['string', 'tuple'].includes(previous.kind)) {
          const count = this.ctx.size(value)
          const space = growth(this, n, previous, count)
          const time = this.ctx.size(previous)
          this.note('time', n, [time], () => ['复制不断增长的序列', '按不可变序列重新拼接的上界估算，每轮都可能复制迄今形成的前缀。', notation(time)])
          changes.push(work(time, space))
        } else this.env.set(label, scalar(join(this.ctx.bound(previous), this.ctx.bound(value))))
      } else {
        if (value.depth === undefined) value.depth = this.loops.length
        if (value.kind === 'unknown' && !value.label) value.label = label
        this.env.set(label, value)
      }
    })
    return sequence(...args, ...changes)
  }
}

export function analyzeComplexity(project: Project, id: string, metric?: Metric): Report | undefined {
  const fn = project.symbols.get(id)
  const file = fn && project.files.get(fn.uri)
  if (!fn || fn.kind !== 'function' || !file) return
  const ctx = new Context(project, fn, metric)
  let result: Work
  try { result = new Frame(ctx, fn).run() }
  catch (e) {
    if (!(e instanceof BudgetExceeded || e instanceof RangeError)) throw e
    result = work(null, null)
    if (metric) ctx.note(metric, file, file.tree.resolveInner(fn.from, 1), [], () => ['分析范围过大', '函数体嵌套或调用链超出本次分析上限。可单独查看其中较小的函数。'])
  }
  const summary = {
    id, name: qualifiedName(fn), file: file.path, line: fn.line,
    time: notation(result.time), space: notation(result.space), dimensions: ctx.dimensions(result.time, result.space)
  }
  if (!metric) return { summary }
  const cost = result[metric]
  if (!ctx.steps.length) ctx.note(metric, file, file.tree.resolveInner(fn.from, 1), [cost], () => [
    !cost ? '信息不足' : metric === 'time' ? '固定数量的操作' : '固定数量的临时值',
    !cost ? '未能从函数中的表达式推断可靠的规模上界。' : metric === 'time' ? '在固定字长、单次基本运算为常量的前提下，执行次数不随输入增长。' : '没有发现随输入规模增加而持续保留的容器或调用栈。', notation(cost)])
  const conclusion = !cost ? '存在未确定的开销，无法给出整体上界。' :
    (metric === 'time' ? '在上述假设下，合并各步的工作量，时间上界为 ' : '排除已有输入，计入新分配的返回值和递归栈，峰值额外空间为 ') + notation(cost) + '。'
  return { summary, explanation: { metric, steps: ctx.steps, conclusion, truncated: ctx.truncated } }
}
