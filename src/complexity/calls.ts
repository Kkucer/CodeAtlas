import type { SyntaxNode as Node } from '@lezer/common'
import { constant, join, logOf, notation, one, type Order, product } from './orders'
import { type Kind, type Scope, type Shape, scalar, sequence, type Work, work } from './model'
import { argsOf } from './syntax'
import { rangeShape } from './loops'

const scalarBuiltins = new Set(['abs', 'round', 'bool', 'float', 'int', 'complex', 'id', 'hash', 'ord', 'chr', 'isinstance', 'issubclass', 'type', 'object',
  'ValueError', 'TypeError', 'IndexError', 'KeyError', 'AssertionError', 'RuntimeError', 'Exception', 'StopIteration', 'ZeroDivisionError'])
const copying = new Set(['list', 'tuple', 'set', 'frozenset', 'dict', 'bytes', 'bytearray'])
const scanning = new Set(['sum', 'min', 'max', 'any', 'all'])
const iteratorMethods = new Set(['items', 'keys', 'values', '__iter__'])
const simpleMethods = new Set(['get', 'popleft', 'popitem', 'discard', 'appendleft', 'bit_length'])
const listMethods = new Set(['index', 'count', 'remove', 'insert', 'reverse', 'clear'])

export function growth(scope: Scope, node: Node, destination: Shape, added: Order, retained: Order = one): Order {
  const factors = scope.loops.slice(destination.depth ?? 0)
  const rounds = product(...factors)
  const count = product(rounds, added)
  const extra = product(count, retained)
  destination.size = join(scope.ctx.size(destination), count)
  destination.owned = join(destination.owned === undefined ? one : destination.owned, extra)
  scope.note('space', node, [...factors, added, retained], () => {
    const terms = [...factors, added]
    if (!constant(retained)) terms.push(retained)
    return ['累计保留的元素', factors.length ?
      '写入的容器跨轮保留元素。按每轮都写入来估算，将各层的迭代次数与单次新增的存储量相乘。' :
      '只计算本次新增的存储量，已有输入不重复计入。',
      !extra ? '新增的存储量不明确。' : terms.length === 1 ? notation(extra) : terms.map(x => notation(x)).join(' × ') + ' → ' + notation(extra)]
  })
  return extra
}

export function consume(scope: Scope, node: Node, source: Shape, copyingTo?: Kind, sorting = false): Work {
  source.explainItems?.()
  const size = scope.ctx.size(source)
  const traversal = source.lazyTime === undefined ? size : join(size, source.lazyTime)
  const time = sorting ? join(traversal, product(size, logOf(size))) : traversal
  const extra = copyingTo ? product(size, source.item?.owned === undefined ? one : source.item.owned) : one
  const space = join(sorting ? size : one, extra, source.lazySpace === undefined ? one : source.lazySpace)
  const value: Shape = copyingTo ? { kind: copyingTo, size, owned: extra, depth: scope.loops.length, item: source.item } : scalar()
  scope.note('time', node, [size, time], () => [
    sorting ? '比较排序' : copyingTo ? '构造容器' : '遍历输入',
    !time ? '无法确定输入长度或生成每项所需的工作量。' : sorting ? '标准比较排序在最坏情况下需要对数级的合并层数，每层处理线性数量的元素。按单次比较为常量估算。' :
      '逐项读取输入，按完整遍历计算。若输入由生成器产生，还要计入生成元素的工作量。',
    sorting && size && !constant(size) ? notation(size, false) + ' × ' + notation(logOf(size), false) + ' → ' + notation(time) : notation(time)
  ])
  scope.note('space', node, [space], () => [
    sorting ? '排序的临时空间' : copyingTo ? '新容器占用的空间' : '逐项处理',
    sorting ? '按 Python 列表排序的最坏情况估计，合并时可能需要线性缓冲区。新建的结果列表也计入峰值。' :
      copyingTo ? '为每个结果保留一个位置。浅拷贝只复制引用，生成器新建且保留的对象另计。' :
        '逐项消费输入，只保留当前元素和固定数量的中间值。生成器内部的临时空间另外计入。',
    notation(space)
  ])
  return work(time, space, value)
}

function method(scope: Scope, node: Node, name: string, base: Shape, args: Shape[]): Work | undefined {
  const element = args[0] ?? scalar()
  if (['append', 'appendleft', 'add', 'setdefault', 'extend', 'update'].includes(name)) {
    const many = name === 'extend' || name === 'update'
    if (many) element.explainItems?.()
    const count = many ? scope.ctx.size(element) : one
    const retained = many ? element.item?.owned : element.owned
    const space = growth(scope, node, base, count, retained)
    const time = many ? join(count, element.lazyTime === undefined ? one : element.lazyTime) : one
    if (many || name === 'add' || name === 'append') scope.note('time', node, [time], () => [
      many ? '批量写入' : '单次写入', many ? '每次写入都需要遍历新增的数据。' :
        name === 'append' ? '列表尾部追加一个元素，单次按摊还常量时间估算。' : '哈希表按通常的均摊查找和写入成本估算。', notation(time)
    ])
    return work(time, join(space, element.lazySpace === undefined ? one : element.lazySpace))
  }
  if (simpleMethods.has(name)) return work()
  if (iteratorMethods.has(name)) return work(one, one, { kind: 'iterator', size: scope.ctx.size(base), item: scope.ctx.item(base) })
  if (name === 'copy') return consume(scope, node, base, base.kind === 'unknown' ? 'list' : base.kind)
  if (name === 'sort') return consume(scope, node, base, undefined, true)
  if (name === 'pop' && (!args.length || element.literal === -1 || ['dict', 'set'].includes(base.kind))) return work(one, one, scope.ctx.item(base))
  if (name === 'remove' && base.kind === 'set') return work()
  if (listMethods.has(name) || name === 'pop') {
    const size = scope.ctx.size(base)
    scope.note('time', node, [size], () => ['线性容器操作',
      ['insert', 'pop'].includes(name) ? '列表中间或开头的写入和删除可能需要移动后续全部元素。' : '最坏情况下需要访问整个容器。', notation(size)])
    return work(size, one)
  }
  if (['strip', 'lower', 'upper', 'casefold', 'split', 'splitlines', 'replace'].includes(name)) {
    return consume(scope, node, base, name.startsWith('split') ? 'list' : 'string')
  }
  if (name === 'join') return consume(scope, node, element, 'string')
}

function builtin(scope: Scope, node: Node, name: string, args: Shape[]): Work | undefined {
  const arg = args[0]
  if (scalarBuiltins.has(name)) return work()
  if (name === 'range') return work(one, one, rangeShape(scope, args))
  if (name === 'len' && arg) return work(one, one, scalar(scope.ctx.size(arg)))
  if (name === 'sorted' && arg) return consume(scope, node, arg, 'list', true)
  if (copying.has(name)) {
    const kind = (name === 'frozenset' ? 'set' : ['bytes', 'bytearray'].includes(name) ? 'string' : name) as Kind
    if (!arg) return work(one, one, { kind, size: one, depth: scope.loops.length, owned: one })
    return consume(scope, node, arg, kind)
  }
  if (scanning.has(name) && arg) {
    if ((name === 'min' || name === 'max') && args.length > 1) return work(one, one, scalar(join(...args.map(a => scope.ctx.bound(a)))))
    return consume(scope, node, arg)
  }
  if (name === 'enumerate' && arg) {
    const size = scope.ctx.size(arg)
    return work(one, one, {
      kind: 'iterator', size, item: { kind: 'tuple', size: one, items: [scalar(size), scope.ctx.item(arg)] },
      lazyTime: arg.lazyTime, lazySpace: arg.lazySpace, explainItems: arg.explainItems
    })
  }
  if (['reversed', 'iter'].includes(name) && arg) return work(one, one, { ...arg, kind: 'iterator', size: scope.ctx.size(arg), owned: one })
  if (name === 'zip' && arg) {
    const lengths = args.map(a => scope.ctx.size(a))
    const size = lengths.some(constant) ? one : join(...lengths)
    scope.note('time', node, lengths, () => ['并行遍历', 'zip 在最短的输入耗尽时停止。不同长度的总和给出保守上界。'])
    return work(one, one, { kind: 'iterator', size, item: { kind: 'tuple', size: one, items: args.map(s => scope.ctx.item(s)) } })
  }
  if (name === 'print') {
    scope.note('time', node, [], () => ['输出操作', '按每次输出固定长度内容估算，忽略设备等待时间。'])
    return work()
  }
  if (name === 'str') return work(one, one, { kind: 'string', size: one })
}

// Resolve project functions before matching a built-in. A local "sorted" may be unrelated to Python's sort.
export function call(scope: Scope, node: Node): Work {
  const fn = node.firstChild
  const params = node.getChild('ArgList')
  if (!fn || !params) return scope.unknown(node, '调用语句尚未写完。')
  const member = fn.name === 'MemberExpression' && fn.lastChild?.name === 'PropertyName'
  const token = member ? fn.lastChild! : fn
  const name = scope.text(token)
  const receiver = member && fn.firstChild ? scope.evaluate(fn.firstChild) : undefined
  const target = scope.ctx.project.hit(scope.file.uri, token.from)?.symbol
  const args: Shape[] = []
  const keyword = new Map<string, Shape>()
  const before: Work[] = receiver ? [receiver] : []
  let callback: Node | undefined
  if (params.getChild('for')) {
    const generator = scope.evaluate(params)
    before.push(generator)
    args.push(generator.value)
  } else for (const parts of argsOf(node)) {
    const n = parts.at(-1)!
    if (['*', '**'].includes(parts[0].name)) return scope.unknown(node, '调用中包含动态展开的参数。')
    const arg = scope.evaluate(n)
    before.push(arg)
    if (parts[1]?.name === 'AssignOp') {
      const key = scope.text(parts[0])
      if (key === 'key' && n.name !== 'None') callback = n
      keyword.set(key, arg.value)
    } else args.push(arg.value)
  }
  let own: Work | undefined
  if (target?.kind === 'function') own = scope.invoke(node, target, args, keyword)
  else if (target?.kind === 'class') {
    const ctor = scope.ctx.project.member(target, '__init__')
    own = ctor ? scope.invoke(node, ctor, args, keyword) : work()
  } else if (member && receiver) own = method(scope, node, name, receiver.value, args)
  else if (!target && fn.name === 'VariableName') {
    let shadowed = false
    for (let s: typeof scope.symbol | undefined = scope.symbol; s; s = s.parent) {
      if (s.names.has(name) || s.imports.has(name)) shadowed = true
    }
    if (!shadowed) own = builtin(scope, node, name, args)
  }
  if (!own) own = scope.unknown(fn, '无法确定 ' + scope.text(fn).slice(0, 70) + ' 的实现或单次开销。')
  if (callback && ['sort', 'sorted', 'min', 'max'].includes(name)) {
    const collection = receiver?.value ?? args[0]
    const picked = scope.ctx.project.hit(scope.file.uri, callback.from)?.symbol
    if (picked?.kind === 'function' && collection) {
      const inner = scope.invoke(callback, picked, [scope.ctx.item(collection)], new Map())
      const count = scope.ctx.size(collection)
      before.push(work(product(count, inner.time), join(inner.space, product(count, inner.value.owned === undefined ? one : inner.value.owned))))
    } else if (callback.name !== 'LambdaExpression' || !/^(?:\w+|\w+\.\w+|\w+\[\d+\])$/u.test(scope.text(callback.lastChild))) {
      before.push(scope.unknown(callback, '排序或选择时的 key 函数开销不明确。'))
    }
  }
  return { ...sequence(...before, own), value: own.value }
}
