import type { SyntaxNode as Node } from '@lezer/common'
import { children } from '../parse'
import { call, consume } from './calls'
import { bindIteration } from './loops'
import { iteration, type Kind, scalar, type Scope, sequence, type Shape, valueWork, type Work, work } from './model'
import { constant, exponential, join, notation, one, type Order, product } from './orders'

const literals: Record<string, Kind> = {
  ArrayExpression: 'list', SetExpression: 'set', TupleExpression: 'tuple', DictionaryExpression: 'dict'
}
const materialized: Record<string, Kind> = {
  ArrayComprehensionExpression: 'list', SetComprehensionExpression: 'set', DictionaryComprehensionExpression: 'dict'
}
const concrete = (v: Shape) => ['list', 'string', 'tuple'].includes(v.kind)
export const retained = (v: Shape): Order => v.owned === undefined ? one : v.owned
const traversal = (scope: Scope, source: Shape) => source.lazyTime === undefined ? scope.ctx.size(source) : join(scope.ctx.size(source), source.lazyTime)

function binary(scope: Scope, node: Node, parts: Node[]): Work {
  const op = scope.text(parts[1])
  const a = scope.evaluate(parts[0]), b = scope.evaluate(parts.at(-1)!)
  const x = a.value, y = b.value
  const { ctx } = scope
  if (parts.some(p => p.name === 'in')) {
    y.explainItems?.()
    const hashed = ['dict', 'set'].includes(y.kind)
    const cost = hashed ? one : traversal(scope, y)
    scope.note('time', node, [cost], () => [hashed ? '哈希查找' : '成员查找',
    hashed ? '字典和集合按普通哈希分布下的均摊常量查找估计。' :
      '按顺序查找估计，最坏情况下需要检查右侧容器的所有元素。', notation(cost)])
    return sequence(a, b, work(cost, y.lazySpace))
  }
  if ((op === '+' || op === '*') && (concrete(x) || concrete(y))) {
    const array = concrete(x) ? x : y
    const other = array === x ? y : x
    const size = op === '+' ? join(ctx.size(x), ctx.size(y)) : product(ctx.size(array), ctx.bound(other))
    for (const metric of ['time', 'space'] as const) scope.note(metric, node, [size], () => [
      op === '+' ? '拼接序列' : '重复序列',
      op === '+' ? '构造新序列要复制两侧元素的引用。' : '重复创建的是元素位置，按原序列长度乘以重复次数计算。', notation(size)])
    const value: Shape = { kind: array.kind, size, owned: join(size, retained(array), retained(other)), depth: scope.loops.length, item: array.item }
    return valueWork(value, a, b, work(size, size))
  }
  if (['==', '!=', '<', '>', '<=', '>='].includes(op) && concrete(x) && concrete(y)) {
    const size = join(ctx.size(x), ctx.size(y))
    scope.note('time', node, [size], () => ['比较序列', '当共同前缀很长时，比较可能逐项检查输入。', notation(size)])
    return sequence(a, b, work(size))
  }
  if (['+', '-', '*', '//', '/', '>>', '%', '**'].includes(op)) {
    const bx = ctx.bound(x), by = ctx.bound(y)
    let bound: Order
    if (op === '*') bound = product(bx, by)
    else if (op === '+' || op === '-') bound = join(bx, by)
    else if (op === '**' && x.literal === 2 && !constant(by)) bound = exponential(by)
    else if (op === '**') bound = y.literal !== undefined && y.literal >= 0 && y.literal <= 8 && Number.isInteger(y.literal)
      ? product(...Array(y.literal).fill(bx)) : null
    else bound = bx
    const value = scalar(bound)
    if (op === '//' && y.literal === 2) {
      const match = /^len\(([^)]+)\)$/.exec(scope.text(parts[0]).replace(/\s/g, ''))
      if (match) value.halfOf = match[1]
    }
    return valueWork(value, a, b)
  }
  return sequence(a, b)
}

function member(scope: Scope, node: Node): Work {
  const sub = node.getChild('Subscript')
  const ref = scope.evaluate(node.firstChild!)
  if (!sub) {
    const label = scope.text(node)
    return valueWork(scope.env.get(label) ?? { kind: 'unknown', label, depth: 0 }, ref)
  }
  const index = children(sub).slice(1, -1)
  const args = index.map(n => scope.evaluate(n))
  const slice = sub.getChild('Slice')
  if (!slice) return valueWork(scope.ctx.item(ref.value), ref, ...args)
  const raw = scope.text(slice).replace(/\s/g, '')
  const small = /^(?:\d+)?:\d+$/.test(raw) || /^-\d+:$/.test(raw)
  const size = small ? one : scope.ctx.size(ref.value)
  const virtual = ref.value.kind === 'iterator'
  const cost = virtual ? one : size
  for (const metric of ['time', 'space'] as const) scope.note(metric, node, [size], () => [
    '计算切片', virtual ? '按惰性的 range 切片估计，不复制全部元素。' :
      small ? '固定长度的切片只复制有界数量的元素。' : '按普通列表或字符串切片估计，要为切片中的元素建立新序列。', notation(cost)])
  return valueWork({ ...ref.value, size, owned: cost, depth: scope.loops.length }, ref, ...args, work(cost, cost))
}

function comprehension(scope: Scope, node: Node, parts: Node[]): Work {
  const start = parts.findIndex(n => n.name === 'for')
  const kind = materialized[node.name] || 'iterator'
  const lazy = kind === 'iterator'
  const env = scope.env
  const depth = scope.loops.length
  let cardinality: Order = one
  let output: Shape = scalar()
  scope.env = new Map(env)
  const first = parts.findIndex((n, j) => j > start && n.name === 'in')
  const eager = lazy && first >= 0 && parts[first + 1] ? scope.evaluate(parts[first + 1]) : undefined

  function walk(i: number): Work {
    if (i >= parts.length - 1) {
      const entries = parts.slice(1, start).filter(c => ![':', ',', 'async'].includes(c.name)).map(c => scope.evaluate(c))
      output = entries.at(-1)?.value || scalar()
      return sequence(...entries)
    }
    if (parts[i].name === 'if' && parts[i + 1]) return sequence(scope.evaluate(parts[i + 1]), walk(i + 2))
    if (parts[i].name !== 'for') return walk(i + 1)
    const inside = parts.findIndex((n, j) => j > i && n.name === 'in')
    if (inside < 0 || !parts[inside + 1]) return scope.unknown(node, '推导式中的迭代范围不完整。')
    const source = i === start && eager ? eager : scope.evaluate(parts[inside + 1])
    source.value.explainItems?.()
    const size = scope.ctx.size(source.value)
    cardinality = product(cardinality, size)
    bindIteration(scope, parts.slice(i + 1, inside), source.value)
    scope.loops.push(size)
    const inner = walk(inside + 2)
    scope.loops.pop()
    const round = iteration(scope, parts[i], size, inner, '推导式对每个输入元素执行内部表达式，筛选条件按最坏情况全部满足估计。')
    return sequence(source, work(source.value.lazyTime, source.value.lazySpace), round)
  }

  const deferred = lazy ? scope.ctx.defer(() => walk(start)) : undefined
  const total = deferred?.value ?? walk(start)
  scope.env = env
  const storage = product(cardinality, retained(output))
  const value: Shape = { kind, size: cardinality, depth, item: output, owned: lazy ? one : storage }
  if (lazy) {
    value.lazyTime = total.time
    value.lazySpace = total.space
    value.explainItems = deferred?.explainItems
    value.owned = eager ? retained(eager.value) : one
    scope.note('time', node, [], () => ['创建生成器', '创建时只求值最外层的迭代对象，内部表达式等到遍历时才执行。'])
    scope.note('space', node, [total.space], () => ['惰性生成元素', '生成器按需产生下一项，除非调用者收集结果，否则不保存整个输出序列。', notation(total.space)])
    return work(eager?.time, eager?.space, value)
  }
  scope.note('space', node, [cardinality, storage], () => ['保留推导式结果',
    '非惰性推导式保留所有匹配的结果。把结果数量上界乘以每项新分配的空间。',
    notation(cardinality) + ' × ' + notation(retained(output)) + ' → ' + notation(storage)])
  return work(total.time, join(storage, total.space), value)
}

function literal(scope: Scope, node: Node, parts: Node[]): Work {
  const kind = literals[node.name]
  const items: Work[] = []
  let spread = false
  let size: Order = one
  for (const part of parts.slice(1, -1)) {
    if ([',', ':'].includes(part.name)) continue
    if (['*', '**'].includes(part.name)) { spread = true; continue }
    const item = scope.evaluate(part)
    if (spread) {
      const unpack = consume(scope, part, item.value, kind)
      size = join(size, scope.ctx.size(item.value))
      items.push(unpack)
    }
    items.push(item)
    spread = false
  }
  const own = join(size, ...items.map(item => retained(item.value)))
  return valueWork({ kind, owned: own, depth: scope.loops.length, size, items: items.map(i => i.value), item: kind === 'list' ? items[0]?.value : undefined }, ...items)
}

export function expression(scope: Scope, node: Node): Work {
  const parts = children(node)
  const text = () => scope.text(node)
  if (Object.hasOwn(literals, node.name)) return literal(scope, node, parts)
  if (node.name.endsWith('ComprehensionExpression') || node.name === 'ArgList' && node.getChild('for')) return comprehension(scope, node, parts)
  switch (node.name) {
    case 'Number': return work(one, one, { ...scalar(), literal: Number(text()) })
    case 'String': case 'ContinuedString': return work(one, one, { kind: 'string', size: one, literal: undefined })
    case 'VariableName': {
      const label = text()
      return work(one, one, scope.env.get(label) ?? { kind: 'unknown', label, depth: 0 })
    }
    case 'LambdaExpression': case 'TypeDef': return work()
    case 'MemberExpression': return member(scope, node)
    case 'CallExpression': return call(scope, node)
    case 'BinaryExpression': return parts.length >= 3 ? binary(scope, node, parts) : scope.unknown(node, '表达式不完整。')
    case 'ParenthesizedExpression': return parts[1] ? scope.evaluate(parts[1]) : work()
    case 'AwaitExpression': return parts.at(-1) ? scope.evaluate(parts.at(-1)!) : work()
    case 'UnaryExpression': {
      const operand = scope.evaluate(parts.at(-1)!)
      if (operand.value.literal !== undefined && scope.text(parts[0]) === '-') operand.value = { ...operand.value, literal: -operand.value.literal }
      return operand
    }
    case 'ConditionalExpression': {
      const yes = scope.evaluate(parts[0]), no = scope.evaluate(parts.at(-1)!)
      const check = scope.evaluate(parts[2])
      const v = constant(retained(yes.value)) ? no.value : yes.value
      return valueWork(v, yes, check, no)
    }
    default: return sequence(...parts.filter(n => n.firstChild).map(n => scope.evaluate(n)))
  }
}
