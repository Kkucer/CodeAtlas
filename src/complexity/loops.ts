import type { SyntaxNode as Node } from '@lezer/common'
import { children } from '../parse'
import { product, join, logOf, notation, one, type Order } from './orders'
import { type Scope, type Shape, scalar } from './model'
import { bodyParts, unwrapped } from './syntax'

export function bindIteration(scope: Scope, targets: Node[], source: Shape) {
  const names = targets.flatMap(t => t.name === 'TupleExpression' ? children(t) : [t]).filter(t => t.name === 'VariableName')
  const item = scope.ctx.item(source)
  names.forEach((n, i) => {
    const value = names.length === 1 ? item : item.items?.[i] ?? scope.ctx.item(item)
    scope.env.set(scope.text(n), value)
  })
}

export interface LoopBound { count: Order; describe: () => string; counter?: string; extent?: Order }

// A lookup before append still sees elements retained by earlier iterations.
export function accountForGrowth(scope: Scope, body: Node) {
  const walk = (n: Node) => {
    if (['FunctionDefinition', 'ClassDefinition', 'ForStatement', 'WhileStatement', 'LambdaExpression'].includes(n.name)) return
    if (n.name === 'CallExpression' || n.name === 'AssignStatement') {
      const raw = scope.text(n).replace(/\s/g, '')
      const match = /^([\p{L}_][\p{L}\p{N}_]*)\.(?:append|add|insert)\(/u.exec(raw) ||
        /^([\p{L}_][\p{L}\p{N}_]*)=\1\+/u.exec(raw)
      const dest = match && scope.env.get(match[1])
      if (dest && ['list', 'set', 'string', 'tuple'].includes(dest.kind)) {
        dest.size = join(scope.ctx.size(dest), product(...scope.loops.slice(dest.depth ?? 0)))
      }
    }
    for (const child of children(n)) if (child.firstChild) walk(child)
  }
  walk(body)
}
function numberOf(scope: Scope, n: Node): Order {
  const arg = unwrapped(n)
  if (arg.name === 'Number') return one
  if (arg.name === 'VariableName') {
    const name = scope.text(arg)
    return scope.ctx.bound(scope.env.get(name) ?? { kind: 'unknown', label: name })
  }
  if (arg.name === 'CallExpression' && scope.text(arg.firstChild) === 'len') {
    const item = children(arg.getChild('ArgList'))[1]
    if (item) return scope.ctx.size(scope.env.get(scope.text(item)) ?? { kind: 'unknown', label: scope.text(item) })
  }
  if (arg.name === 'BinaryExpression') {
    const [a, op, b] = children(arg)
    if (b && ['+', '-'].includes(scope.text(op))) return join(numberOf(scope, a), numberOf(scope, b))
  }
  return null
}

function binarySearch(scope: Scope, body: Node, lo: string, hi: string) {
  const midpoints = new Set<string>()
  let left = false, right = false
  const walk = (n: Node) => {
    if (n.name === 'AssignStatement') {
      const [target, , rhs] = children(n)
      if (!rhs || target.name !== 'VariableName') return
      const name = scope.text(target)
      const expr = scope.text(rhs).replace(/\s/g, '')
      if (expr === '(' + lo + '+' + hi + ')//2' || expr === '(' + hi + '+' + lo + ')//2' ||
        expr === lo + '+(' + hi + '-' + lo + ')//2' || expr === '(' + lo + '+' + hi + ')>>1') midpoints.add(name)
      for (const mid of midpoints) {
        if (name === lo && expr === mid + '+1') left = true
        if (name === hi && (expr === mid + '-1' || expr === mid)) right = true
      }
    } else if (n.name === 'Body' || n.name === 'IfStatement' || n.name === 'StatementGroup') {
      for (const child of children(n)) walk(child)
    }
  }
  walk(body)
  return left && right
}

export function whileBound(scope: Scope, condition: Node, body: Node): LoopBound {
  const unknown = { count: null, describe: () => '没有识别出保证进度的更新规则，无法从条件推断迭代上界。' }
  const test = unwrapped(condition)
  const statements = bodyParts(body)
  if (statements.some(n => ['ReturnStatement', 'BreakStatement', 'RaiseStatement'].includes(n.name))) {
    return { count: one, describe: () => '循环体会直接退出，最多执行一轮。' }
  }
  if (test.name === 'VariableName') {
    const value = scope.env.get(scope.text(test))
    if (value && ['list', 'set', 'dict'].includes(value.kind) &&
      statements.some(n => scope.text(n).replace(/\s/g, '') === scope.text(test) + '.pop()') &&
      !statements.some(n => /\.(append|extend|add|insert|update)\s*\(/.test(scope.text(n)))) {
      return { count: scope.ctx.size(value), describe: () => '每轮从容器中移除一个元素，迭代次数与初始元素数同阶。' }
    }
  }
  const [a, op, b] = children(test)
  const cmp = scope.text(op)
  const less = ['<', '<='].includes(cmp)
  if (test.name !== 'VariableName' && (!b || !['<', '<=', '>', '>=', '!='].includes(cmp))) return unknown
  const left = b ? a : test
  const first = scope.text(left), last = scope.text(b)
  const bound = join(numberOf(scope, left), b ? numberOf(scope, b) : one)
  if (b && bound && (less || cmp === '>' || cmp === '>=') && binarySearch(scope, body, less ? first : last, less ? last : first)) {
    return { count: logOf(bound), describe: () => '左右边界按中点缩小待查区间。若每轮都舍弃约一半，经过 k 轮后剩下约 ' + notation(bound, false) + ' / 2ᵏ 项，缩至 1 项需要对数级轮数。' }
  }
  if (statements.some(n => n.name === 'ContinueStatement' || n.getChild('Body')?.getChild('ContinueStatement'))) return unknown
  for (const stmt of statements) {
    if (!['UpdateStatement', 'AssignStatement'].includes(stmt.name)) continue
    const [name, assign, rhs] = children(stmt)
    if (!rhs || name.name !== 'VariableName') continue
    const counter = scope.text(name)
    if (counter !== first && counter !== last) continue
    if (statements.some(s => s !== stmt && ['UpdateStatement', 'AssignStatement'].includes(s.name) && scope.text(s.firstChild) === counter)) return unknown
    let operator = scope.text(assign).slice(0, -1)
    let step = rhs
    if (!operator && rhs.name === 'BinaryExpression') {
      const [v, token, arg] = children(rhs)
      if (!arg || scope.text(v) !== counter) continue
      operator = scope.text(token)
      step = arg
    }
    const amount = Number(scope.text(step))
    if (step.name !== 'Number' || !Number.isFinite(amount) || amount <= 0) continue
    const increasing = counter === first ? less : !less
    if ((operator === '+' && increasing || operator === '-' && !increasing) && b) {
      return { count: bound, counter, extent: bound, describe: () => '计数器 ' + counter + ' 每次向边界移动固定步长 ' + amount + '。将初始距离除以常数，增长阶不变。' }
    }
    const grows = increasing && operator === '*' && amount > 1
    const shrinks = !increasing && (operator === '//' && amount > 1 || operator === '>>')
    if ((grows || shrinks) && bound) {
      const start = scope.env.get(counter)
      if (grows && start?.literal !== undefined && start.literal <= 0) return unknown
      return { count: logOf(bound), counter, extent: bound, describe: () => counter + (grows ? ' 每轮按固定倍数增大' : ' 每轮按固定比例缩小') + '。达到边界所需轮数与 ' + notation(logOf(bound), false) + ' 同阶。' }
    }
  }
  return unknown
}

export function rangeShape(scope: Scope, args: Shape[]): Shape {
  const sizes = args.slice(0, 2).map(v => scope.ctx.bound(v))
  const size = join(...sizes)
  return { kind: 'iterator', size, item: scalar(size), owned: one }
}
