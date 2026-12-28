import type { SyntaxNode as Node } from '@lezer/common'
import { lineAt, Parsed, Position, Span, SymbolInfo } from './model'
import { children } from './parse'
import type { Project } from './project'

export type StepKind = 'action' | 'call' | 'branch' | 'loop' | 'guard' | 'scope' | 'cleanup' |
  'return' | 'raise' | 'break' | 'continue' | 'yield' | 'await' | 'define' | 'unknown'

export interface Destination { id: string; name: string }
export interface Step extends Position {
  index: number
  endLine: number
  kind: StepKind
  label: string
  code: string
  links: Destination[]
  lanes?: Lane[]
  closes?: boolean
}
export interface Lane {
  label: string
  steps: Step[]
  repeat?: boolean
  header?: Step
}
export interface Section {
  id: string
  name: string
  category: 'function' | 'class' | 'construct' | 'method' | 'module'
  signature: string
  file: string
  line: number
  steps: Step[]
  end?: string
  inherited?: string
  doc?: string
}
export interface Workflow extends Destination {
  kind: 'function' | 'class' | 'module'
  parent?: Destination
  bases: Destination[]
  sections: Section[]
  truncated: boolean
  incomplete: boolean
}

export function workflowOwner(symbol?: SymbolInfo) {
  while (symbol && !['function', 'class', 'module'].includes(symbol.kind)) symbol = symbol.parent
  return symbol
}

function destination(symbol: SymbolInfo): Destination {
  const owner = symbol.parent
  return { id: symbol.id, name: owner && owner.kind !== 'module' ? owner.name + '.' + symbol.name : symbol.name }
}

function declaration(file: Parsed, symbol: SymbolInfo): Node | undefined {
  if (symbol.kind === 'module') return file.tree.topNode
  let n: Node | null = file.tree.resolveInner(symbol.from, 1)
  while (n) {
    if (n.name === 'FunctionDefinition' || n.name === 'ClassDefinition') return n
    if (n.name === 'AssignStatement') {
      let value = n.lastChild
      while (value?.name === 'ParenthesizedExpression') value = value.firstChild?.nextSibling || null
      if (value?.name === 'LambdaExpression') return value
    }
    n = n.parent
  }
}

function statements(body: Node, skipDoc: boolean) {
  const list = children(body).flatMap(n => n.name === 'StatementGroup' ? children(n) : [n])
    .filter(n => n.name !== ':' && n.name !== ';')
  if (skipDoc && list[0]?.name === 'ExpressionStatement' && list[0].firstChild?.name === 'String') list.shift()
  return list
}

function closes(steps: Step[]) { return !!steps.at(-1)?.closes }

function canBreak(steps: Step[]): boolean {
  return steps.some(s => s.kind === 'break' || s.lanes?.some(l => !l.repeat && canBreak(l.steps)))
}

// Use syntax tokens rather than the gap between bodies, which may contain comments.
function clauseHeader(body: Node) {
  let token = body.prevSibling
  while (token && !['elif', 'else', 'except', 'finally', 'case'].includes(token.name)) {
    if (token.name === 'Body') break
    token = token.prevSibling
  }
  return span(token?.from ?? body.from, body.from)
}

function span(from: number, to: number): Span { return { from, to: Math.max(from, to) } }
function plain(text: string, limit = 180) {
  const value = text.trim().replace(/\s*\r?\n\s*/g, ' ')
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value
}

// Extract one symbol at a time, reusing the parser tree of the indexed document.
// The lookup table stays in the extension host. Webview clicks only name a step.
export class WorkflowBuilder {
  readonly positions: Position[] = []
  private truncated = false
  private incomplete = false
  private depth = 0
  private file!: Parsed
  private readonly maxSteps = 1200
  constructor(private readonly project: Project) {}

  build(id: string): Workflow | undefined {
    this.truncated = this.incomplete = false
    this.positions.length = 0
    const symbol = workflowOwner(this.project.symbols.get(id))
    if (!symbol) return
    const sections: Section[] = []
    const add = (s: SymbolInfo, category: Section['category'], inherited?: string) => {
      const section = this.section(s, category, inherited)
      if (section && (category !== 'class' || section.steps.length)) sections.push(section)
    }
    const bases: Destination[] = []
    if (symbol.kind === 'class') {
      for (const edge of this.project.edges) {
        if (edge.source === symbol.id && edge.relation === '继承') {
          const base = this.project.symbols.get(edge.target)
          if (base?.kind === 'class') bases.push(destination(base))
        }
      }
      add(symbol, 'class')
      // Methods are separate entry points. Neither source order nor a static
      // dependency determines when the user will invoke a particular method.
      const constructors = new Set(['__new__', '__init__'])
      for (const name of constructors) {
        const fn = this.project.member(symbol, name)
        if (fn?.kind === 'function') add(fn, 'construct', fn.parent !== symbol ? fn.parent?.name : undefined)
      }
      for (const fn of symbol.children) {
        if (fn.kind === 'function' && !constructors.has(fn.name)) add(fn, 'method')
      }
    } else add(symbol, symbol.kind === 'module' ? 'module' : 'function')
    const parent = symbol.parent
    return {
      ...destination(symbol), kind: symbol.kind === 'module' || symbol.kind === 'class' ? symbol.kind : 'function',
      parent: parent && parent.kind !== 'module' ? destination(parent) : undefined,
      bases, sections, truncated: this.truncated, incomplete: this.incomplete
    }
  }

  private section(s: SymbolInfo, category: Section['category'], inherited?: string): Section | undefined {
    this.file = this.project.files.get(s.uri)!
    const node = declaration(this.file, s)
    if (!node) { this.incomplete = true; return }
    if (this.positions.length >= this.maxSteps) { this.truncated = true; return }
    if (this.file.incomplete) {
      node.toTree().iterate({ enter: child => {
        if (child.type.isError) this.incomplete = true
        return !this.incomplete
      } })
    }
    let steps: Step[]
    if (node.name === 'LambdaExpression') {
      steps = node.lastChild ? [this.result(node.lastChild, node.lastChild)] : []
    } else {
      const body = node.name === 'Script' ? node : node.getChild('Body')
      if (!body) { this.incomplete = true; return }
      const list = statements(body, true).filter(n => {
        if (category !== 'class') return true
        return n.name !== 'FunctionDefinition' && !n.getChild('FunctionDefinition')
      })
      steps = this.sequence(list)
    }
    let end: string | undefined
    if (!closes(steps) && !this.truncated) {
      if (category === 'class') end = '类定义完成'
      else if (category === 'module') end = '模块执行完毕'
      else if (s.generator) end = '生成结束'
      else if (s.name === '__init__') end = '初始化完成'
      else end = '返回 None'
    }
    return {
      id: s.id, name: s.name, category, file: this.file.path, line: s.line,
      signature: s.signature || s.name, doc: s.doc && plain(s.doc.split('\n')[0], 160),
      steps, end, inherited
    }
  }

  private text(range: Span) {
    return plain(this.file.text.slice(range.from, range.to))
  }

  private make(range: Span, kind: StepKind, label: string, code = this.text(range)): Step {
    const { from, to } = range
    const { uri, starts } = this.file
    const line = lineAt(starts, from)
    const index = this.positions.push({ uri, from, to, line }) - 1
    const links: Destination[] = []
    // Hits are sorted by source position. Ignore calls inside nested definitions
    // and child branches by passing the header range only for compound statements.
    const hits = this.project.hits.get(uri) || []
    let low = 0, high = hits.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (hits[mid].from < from) low = mid + 1
      else high = mid
    }
    for (let i = low; i < hits.length && hits[i].from < to; i++) {
      const hit = hits[i]
      if (hit.relation !== '调用' && !(kind === 'define' && !hit.relation)) continue
      if (!['function', 'class'].includes(hit.symbol.kind)) continue
      if (!links.some(l => l.id === hit.symbol.id)) links.push(destination(hit.symbol))
    }
    return { index, kind, label, code, links, uri, from, to, line, endLine: lineAt(starts, Math.max(from, to - 1)),
      closes: ['return', 'raise', 'break', 'continue'].includes(kind) }
  }

  private sequence(list: Node[]): Step[] {
    const result: Step[] = []
    for (const n of list) {
      if (this.positions.length >= this.maxSteps) { this.truncated = true; break }
      if (closes(result)) break
      result.push(...this.statement(n))
    }
    return result
  }

  private block(body: Node) {
    if (this.depth >= 32) { this.truncated = true; return [] }
    this.depth++
    const result = this.sequence(statements(body, false))
    this.depth--
    return result
  }

  private conditional(expr: Node, prefix: string, returning: boolean, depth = 0): Step | undefined {
    if (depth > 32 || this.positions.length >= this.maxSteps) { this.truncated = true; return }
    while (expr.name === 'ParenthesizedExpression' && expr.firstChild?.nextSibling) expr = expr.firstChild.nextSibling
    if (expr.name !== 'ConditionalExpression') return
    const [yes, , condition, , no] = children(expr)
    if (!yes || !condition || !no) return
    const step = this.make(condition, 'branch', '判断')
    const option = (node: Node) => this.conditional(node, prefix, returning, depth + 1) ||
      this.make(node, returning ? 'return' : 'action', returning ? '返回' : '赋值', prefix + this.text(node))
    step.lanes = [{ label: '成立', steps: [option(yes)] }, { label: '否则', steps: [option(no)] }]
    step.closes = returning
    return step
  }

  private result(range: Node, expr?: Node): Step {
    const conditional = expr && this.conditional(expr, '', true)
    if (conditional) return conditional
    const value = range === expr ? this.text(range) : this.text(range).replace(/^return\b\s*/, '') || 'None'
    return this.make(range, 'return', value.startsWith('await ') ? '等待并返回' : '返回', value)
  }

  private statement(n: Node): Step[] {
    const list = children(n)
    const bodies = n.getChildren('Body')
    const body = bodies[0]
    const kind = n.name
    if (n.type.isError) {
      this.incomplete = true
      return [this.make(n, 'unknown', '待补全', this.text(n) || '…')]
    }
    if (kind === 'IfStatement' && body) {
      const first = this.make(span(n.from, body.from), 'branch', '判断', this.text(span(list[0].to, body.from)))
      const lanes: Lane[] = [{ label: '成立', steps: this.block(body) }]
      let otherwise = false
      for (let i = 1; i < bodies.length; i++) {
        const token = clauseHeader(bodies[i])
        const header = this.text(token)
        otherwise = header === 'else'
        const lane = this.block(bodies[i])
        lanes.push({ label: otherwise ? '否则' : header.replace(/^elif\s+/, '否则若 '), steps: lane,
          header: this.make(token, 'branch', '分支') })
      }
      if (!otherwise) lanes.push({ label: '否则', steps: [] })
      first.lanes = lanes
      first.closes = lanes.every(l => closes(l.steps))
      return [first]
    }
    if (kind === 'MatchStatement') {
      const match = n.getChild('MatchBody')
      if (match) {
        const step = this.make(span(n.from, match.from), 'branch', '匹配', this.text(span(list[0].to, match.from)))
        const lanes: Lane[] = []
        let fallback = false
        for (const clause of match.getChildren('MatchClause')) {
          const b = clause.getChild('Body')
          if (!b) continue
          const label = this.text(span(clause.from, b.from)).replace(/^case\s+/, '')
          if (clause.getChild('CapturePattern') && !clause.getChild('Guard')) fallback = true
          lanes.push({ label: label === '_' ? '其他情况' : label, steps: this.block(b),
            header: this.make(span(clause.from, b.from), 'branch', '匹配分支') })
        }
        if (!fallback) lanes.push({ label: '未匹配', steps: [] })
        step.lanes = lanes
        step.closes = lanes.every(l => closes(l.steps))
        return [step]
      }
    }
    if ((kind === 'ForStatement' || kind === 'WhileStatement') && body) {
      const loop = kind === 'ForStatement'
      const code = this.text(span(n.from, body.from)).replace(/^(?:async\s+)?(?:for|while)\s+/, '')
      const step = this.make(span(n.from, body.from), 'loop', loop ? n.getChild('async') ? '异步遍历' : '遍历' : '循环判断', code)
      const repeat = this.block(body)
      const otherwise = bodies[1] ? this.block(bodies[1]) : []
      const unconditional = !loop && /^(?:True|1)$/.test(code)
      step.lanes = [{ label: loop ? '逐项执行' : '条件成立', steps: repeat, repeat: true }]
      if (!unconditional) step.lanes.push({
        label: loop ? '遍历完成' : '条件不成立', steps: otherwise,
        header: bodies[1] ? this.make(clauseHeader(bodies[1]), 'branch', '正常结束') : undefined
      })
      step.closes = !canBreak(repeat) && (unconditional || closes(otherwise))
      return [step]
    }
    if (kind === 'TryStatement' && body) {
      const step = this.make(span(n.from, body.from), 'guard', '异常处理', 'try')
      const primary = this.block(body)
      const lanes: Lane[] = [{ label: '尝试执行', steps: primary }]
      let cleanup: Step | undefined
      for (let i = 1; i < bodies.length; i++) {
        const b = bodies[i]
        const token = clauseHeader(b)
        const header = this.text(token)
        const part = this.block(b)
        if (header === 'finally') {
          cleanup = this.make(token, 'cleanup', '始终执行', 'finally')
          cleanup.lanes = [{ label: '退出前清理', steps: part }]
          cleanup.closes = closes(part)
        } else if (header === 'else') {
          if (!closes(primary)) {
            const success = this.make(token, 'scope', '无异常时', 'else')
            success.lanes = [{ label: '正常完成', steps: part }]
            success.closes = closes(part)
            primary.push(success)
          }
        } else {
          lanes.push({ label: header === 'except' ? '捕获异常' : header.replace(/^except/, '捕获'), steps: part,
            header: this.make(token, 'guard', '异常分支') })
        }
      }
      step.lanes = lanes
      step.closes = lanes.every(l => closes(l.steps))
      if (!cleanup) return [step]
      cleanup.closes ||= step.closes
      step.closes = false
      return [step, cleanup]
    }
    if (kind === 'WithStatement' && body) {
      const step = this.make(span(n.from, body.from), 'scope', n.getChild('async') ? '异步上下文' : '进入上下文')
      const inner = this.block(body)
      step.lanes = [{ label: '执行后退出上下文', steps: inner }]
      step.closes = closes(inner)
      return [step]
    }
    if (['DecoratedStatement', 'FunctionDefinition', 'ClassDefinition'].includes(kind)) {
      const def = n.getChild('FunctionDefinition') || n.getChild('ClassDefinition') || n
      const end = def.getChild('Body')?.from || def.to
      return [this.make(span(def.from, end), 'define', def.name === 'ClassDefinition' ? '定义类' : '定义函数')]
    }
    if (kind === 'ReturnStatement') return [this.result(n, list.length === 2 ? list[1] : undefined)]
    if (kind === 'AssignStatement' && n.lastChild && n.getChild('AssignOp')) {
      const conditional = this.conditional(n.lastChild, this.text(span(n.from, n.lastChild.from)) + ' ', false)
      if (conditional) return [conditional]
      if (n.lastChild.name === 'LambdaExpression') return [this.make(n, 'define', '定义函数')]
    }
    if (kind === 'AssertStatement' && list[1]) {
      const step = this.make(list[1], 'branch', '断言')
      step.lanes = [
        { label: '成立', steps: [] },
        { label: '否则', steps: [this.make(n, 'raise', '抛出异常', 'AssertionError')] }
      ]
      return [step]
    }
    const simple: Record<string, [StepKind, string]> = {
      BreakStatement: ['break', '跳出循环'], ContinueStatement: ['continue', '进入下一轮'],
      RaiseStatement: ['raise', '抛出异常'], YieldStatement: ['yield', '产出并暂停'],
      PassStatement: ['action', '占位'], ImportStatement: ['action', '导入'],
      UpdateStatement: ['action', '更新'], AssignStatement: ['action', '赋值'],
      DeleteStatement: ['action', '删除'], ScopeStatement: ['action', '声明作用域']
    }
    let [type, label] = simple[kind] || ['action', '执行']
    if (type !== 'action') return [this.make(n, type, label)]
    if (n.getChild('AwaitExpression')) { type = 'await'; label = '等待' }
    else if (n.getChild('YieldExpression')) { type = 'yield'; label = '产出并暂停' }
    else if (n.getChild('CallExpression')) { type = 'call'; label = kind === 'AssignStatement' ? '调用并赋值' : kind === 'UpdateStatement' ? '调用并更新' : '调用' }
    return [this.make(n, type, label)]
  }
}
