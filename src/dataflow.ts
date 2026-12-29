import type { SyntaxNode as Node } from '@lezer/common'
import { lineAt, Position, Span, SymbolInfo } from './model'
import { children, declaration } from './parse'
import type { Project } from './project'

export interface DataStep extends Position {
  kind: 'source' | 'process' | 'sink'
  label: string
  code: string
  inputs: number[]
  target?: string
}

export interface DataFlow {
  id: string
  steps: DataStep[]
  truncated: boolean
  incomplete: boolean
}

type State = Map<string, number[]>
const distinct = (values: number[]) => [...new Set(values)]
const skip = new Set(['FunctionDefinition', 'ClassDefinition', 'DecoratedStatement', 'ImportStatement', 'TypeDef', 'ParamList', 'LambdaExpression'])

function merge(states: State[]) {
  const result: State = new Map()
  for (const state of states) {
    for (const [key, values] of state) result.set(key, distinct([...(result.get(key) || []), ...values]))
  }
  return result
}

// A local, forward def-use analysis. Each write creates a fresh value. Branches
// join sets of possible definitions, never an arbitrary last-visited branch.
export function dataFlow(project: Project, id: string): DataFlow | undefined {
  let owner = project.symbols.get(id)
  while (owner && !['module', 'function', 'class'].includes(owner.kind)) owner = owner.parent
  if (!owner) return
  const file = project.files.get(owner.uri)!
  const root = declaration(file, owner)
  const body = root?.name === 'Script' ? root : root?.name === 'LambdaExpression' ? root.lastChild : root?.getChild('Body')
  if (!body) return
  const steps: DataStep[] = []
  const result = { id: owner.id, steps, truncated: false, incomplete: file.incomplete }
  const raw = (n: Span) => file.text.slice(n.from, n.to).replace(/\s+/g, ' ').trim().slice(0, 160)
  const resolve = (n: Node) => project.hit(file.uri, n.from)?.symbol
  let state: State = new Map()

  function add(n: Span, kind: DataStep['kind'], label: string, inputs: number[], target?: SymbolInfo, code = raw(n)) {
    if (steps.length >= 240) { result.truncated = true; return [] }
    const index = steps.push({
      uri: file.uri, line: lineAt(file.starts, n.from), from: n.from, to: n.to,
      kind, label, code, inputs: distinct(inputs), target: target?.id
    }) - 1
    return [index]
  }

  function read(n: Node) {
    const s = resolve(n)
    if (!s || !['parameter', 'variable', 'field'].includes(s.kind) ||
      (s.kind === 'parameter' && ['self', 'cls'].includes(s.name))) return []
    const known = state.get(s.id)
    if (known) return known
    const label = s.kind === 'field' ? '属性' : s.kind === 'parameter' ? '参数' : '外部变量'
    const value = add(n, 'source', label, [], s, s.kind === 'field' ? s.parent!.name + '.' + s.name : s.name)
    state.set(s.id, value)
    return value
  }

  function write(token: Node, span: Span, inputs: number[], label: string) {
    if (['TupleExpression', 'ArrayExpression', 'ParenthesizedExpression'].includes(token.name)) {
      for (const child of children(token)) write(child, span, inputs, label)
      return
    }
    if (!['VariableName', 'MemberExpression'].includes(token.name)) return
    const name = token.name === 'MemberExpression' && token.lastChild?.name === 'PropertyName' ? token.lastChild : token
    const s = resolve(name)
    if (s?.kind === 'function') return
    const value = add(span, inputs.length ? 'process' : 'source', label, inputs)
    if (s) state.set(s.id, value)
  }

  function expression(n: Node, depth: number): number[] {
    if (depth > 64) { result.truncated = true; return [] }
    if (result.truncated || skip.has(n.name)) return []
    const items = children(n)
    const visit = (child: Node) => expression(child, depth + 1)
    if (n.name === 'VariableName' || n.name === 'PropertyName') return read(n)
    if (n.name === 'CallExpression' && items[0]) {
      const callee = items[0]
      const token = callee.lastChild?.name === 'PropertyName' ? callee.lastChild : callee
      const fn = resolve(token)
      const resolved = fn && ['function', 'class'].includes(fn.kind) ? fn : undefined
      const name = raw(token)
      const receiver = callee.name === 'MemberExpression' ? callee.firstChild : undefined
      const inputs = receiver ? [...visit(receiver)] : callee.name === 'CallExpression' ? [...visit(callee)] : []
      const args = children(n.getChild('ArgList'))
      for (const [i, arg] of args.entries()) if (args[i + 1]?.name !== 'AssignOp') inputs.push(...visit(arg))
      const input = !resolved && /^(input|read|readline|readlines|read_text|read_bytes|recv|load|open)$/.test(name)
      const output = !resolved && /^(print|write|writelines|write_text|write_bytes|send|sendall|dump)$/.test(name)
      const mutation = receiver && /^(append|extend|insert|update|add|setdefault)$/.test(name)
      const value = add(n, input ? 'source' : output ? 'sink' : 'process',
        input ? '输入' : output ? '输出' : mutation ? '更新容器' : '调用', inputs, resolved)
      if (mutation && receiver) {
        const container = resolve(receiver.lastChild?.name === 'PropertyName' ? receiver.lastChild : receiver)
        if (container) state.set(container.id, value)
      }
      return value
    }
    if (n.name === 'NamedExpression' && items[0] && n.lastChild) {
      const inputs = visit(n.lastChild)
      write(items[0], n, inputs, '赋值')
      return read(items[0])
    }
    if (n.name.endsWith('ComprehensionExpression') && n.getChild('for')) {
      const start = items.findIndex(c => c.name === 'for')
      const inputs: number[] = []
      for (let i = start; i < items.length; i++) {
        if (items[i].name !== 'for') { inputs.push(...visit(items[i])); continue }
        const first = i
        while (i < items.length && items[i].name !== 'in') i++
        if (!items[i + 1]) break
        const base = visit(items[i + 1])
        for (const child of items.slice(first + 1, i)) write(child, { from: items[first].from, to: items[i + 1].to }, base, '取元素')
        i++
      }
      return [...inputs, ...items.slice(0, start).flatMap(visit)]
    }
    return distinct(items.flatMap(visit))
  }

  function walk(n: Node, depth = 0): boolean {
    if (depth > 64) { result.truncated = true; return false }
    if (result.truncated || skip.has(n.name)) return false
    const items = children(n)
    const expr = (child: Node) => expression(child, 0)
    const bodies = n.getChildren('Body')
    if (['Body', 'Script', 'StatementGroup'].includes(n.name)) {
      for (const child of items) if (walk(child, depth + 1)) return true
    } else if (n.name === 'AssignStatement' || n.name === 'UpdateStatement') {
      let last = items.length - 1
      while (last >= 0 && !['AssignOp', 'UpdateOp'].includes(items[last].name)) last--
      if (last < 1) return false
      const lhs = items.slice(0, last).filter(c => ['VariableName', 'MemberExpression', 'TupleExpression', 'ArrayExpression', 'ParenthesizedExpression'].includes(c.name))
      const rhs = items.slice(last + 1).filter(c => c.name !== ',')
      if (rhs[0]?.name === 'LambdaExpression') return false
      const tuple = rhs[0]?.name === 'TupleExpression' && lhs.length > 1
      const values = (tuple ? children(rhs[0]).filter(c => !['(', ')', ','].includes(c.name)) : rhs).map(expr)
      const update = n.name === 'UpdateStatement'
      const all = values.flat()
      lhs.forEach((token, index) => {
        const inputs = values.length === lhs.length ? values[index] : all
        const indexed = token.name === 'MemberExpression' && token.lastChild?.name === ']'
        write(indexed ? token.firstChild! : token, n, update || indexed ? [...expr(token), ...inputs] : inputs,
          update ? '更新' : lhs.length > 1 ? '写入 ' + raw(token) : '赋值')
      })
    } else if (['ReturnStatement', 'YieldStatement', 'RaiseStatement'].includes(n.name)) {
      add(n, 'sink', n.name === 'ReturnStatement' ? '返回' : n.name === 'YieldStatement' ? '产出' : '抛出', items.slice(1).flatMap(expr))
      return n.name !== 'YieldStatement'
    } else if (n.name === 'IfStatement' || n.name === 'TryStatement' || n.name === 'MatchStatement') {
      // Calls and assignment expressions in the predicate can produce data.
      // The predicate itself is a control dependency, not an assignment input.
      if (n.name !== 'TryStatement' && items[1]) expr(items[1])
      const clauses = n.name === 'MatchStatement' ? n.getChild('MatchBody')?.getChildren('MatchClause')
        .flatMap(c => c.getChildren('Body')) || [] : bodies
      const paths: State[] = []
      const original = state
      if (n.name !== 'IfStatement' || !n.getChild('else')) paths.push(original)
      let cleanup: Node | undefined
      for (const clause of clauses) {
        if (clause.prevSibling?.name === 'finally') { cleanup = clause; continue }
        state = new Map(original)
        if (!walk(clause, depth + 1)) paths.push(state)
      }
      state = merge(paths)
      if (cleanup) return walk(cleanup, depth + 1)
      return !paths.length
    } else if (bodies.length) {
      const before = new Map(state)
      if (n.name === 'ForStatement') {
        const i = items.findIndex(c => c.name === 'in')
        if (i > 0 && items[i + 1]) {
          const inputs = expr(items[i + 1])
          for (const token of items.slice(0, i)) write(token, { from: n.from, to: bodies[0].from }, inputs, '取元素')
        }
      } else if (n.name === 'WhileStatement' && items[1]) expr(items[1])
      else if (n.name === 'WithStatement') {
        items.forEach((c, i) => {
          if (items[i + 1]?.name === 'as' && items[i + 2]) {
            const target = items[i + 2]
            write(target, { from: c.from, to: target.to }, expr(c), '绑定资源')
          }
        })
      }
      const exited = walk(bodies[0], depth + 1)
      if (['ForStatement', 'WhileStatement'].includes(n.name)) {
        state = exited ? before : merge([before, state])
        if (bodies[1]) walk(bodies[1], depth + 1)
      } else return exited
    } else if (n.name === 'ExpressionStatement') expr(n)
    return false
  }

  for (const p of owner.children) {
    if (p.kind === 'parameter' && !['self', 'cls'].includes(p.name)) {
      state.set(p.id, add(p, 'source', '参数', [], undefined, p.name + (p.annotation ? ' · ' + p.annotation : '')))
    }
  }
  if (root?.name === 'LambdaExpression') add(body, 'sink', '返回', expression(body, 0))
  else walk(body)
  return result
}
