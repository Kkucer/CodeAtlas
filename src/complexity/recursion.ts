import type { SyntaxNode as Node } from '@lezer/common'
import { argsOf } from './syntax'
import { type Scope, type Work, work } from './model'
import { constant, exponential, halving, logOf, notation, type Order, product, single } from './orders'

export interface Recurrence {
  node: Node
  name: string
  kind: 'decrement' | 'half' | 'unknown'
  scale: Order
}

export function recursiveCall(scope: Scope, node: Node): Recurrence {
  const unknown: Recurrence = { node, name: '', kind: 'unknown', scale: null }
  if (scope.loops.length) return unknown
  const args = argsOf(node)
  const parameters = scope.symbol.children.filter(c => c.kind === 'parameter' && !['self', 'cls'].includes(c.name))
  for (const [i, parts] of args.entries()) {
    const expression = scope.text(parts.at(-1)).replace(/\s/g, '')
    const name = parts.length === 3 ? scope.text(parts[0]) : parameters[i]?.name
    const arg = name && scope.env.get(name)
    if (!name || !arg || !expression.startsWith(name)) continue
    const delta = expression.slice(name.length)
    if (/^-[1-9]\d*$/.test(delta)) return { node, name, kind: 'decrement', scale: scope.ctx.bound(arg) }
    if (['//2', '>>1'].includes(delta)) return { node, name, kind: 'half', scale: scope.ctx.bound(arg) }
    if (/^\[(?:[1-9]\d*:|:-[1-9]\d*)\]$/.test(delta)) return { node, name, kind: 'decrement', scale: scope.ctx.size(arg) }
    const cut = /^\[:?([^:]+):?\]$/.exec(delta)?.[1]
    if (cut && delta.includes(':') && (cut === 'len(' + name + ')//2' || scope.env.get(cut)?.halfOf === name)) {
      return { node, name, kind: 'half', scale: scope.ctx.size(arg) }
    }
  }
  return unknown
}

export function closeRecursion(scope: Scope, workload: Work, sites: Recurrence[], hasBase: boolean, decorators: string[]): Work {
  if (!sites.length) return workload
  const first = sites[0], scale = first.scale
  if (!hasBase || !single(scale) || first.kind === 'unknown' || sites.length > 2 ||
    sites.some(s => s.kind !== first.kind || s.name !== first.name)) {
    return scope.unknown(first.node, '递归的停止条件、子问题规模或分支数不明确，无法建立可靠的递推式。')
  }
  const half = first.kind === 'half'
  const branches = sites.length === 2 ? 2 : 1
  const cached = decorators.some(text => /^@(?:functools\.)?(?:cache$|lru_cache\((?:maxsize=)?None\))/.test(text))
    && scope.symbol.children.filter(s => s.kind === 'parameter' && !['self', 'cls'].includes(s.name)).length === 1
  const depth = half ? logOf(scale) : scale
  let time: Order, space: Order
  if (half) {
    time = halving(workload.time, scale, cached ? 1 : branches)
    space = halving(workload.space, scale, 1)
  } else {
    const factor = branches === 2 && !cached ? exponential(scale) : scale
    time = product(factor, workload.time)
    space = product(scale, workload.space)
  }
  const n = notation(scale, false)
  scope.note('time', first.node, [scale, time], () => {
    const next = half ? n + '/2' : n + ' − 1'
    const equation = (cached ? '不同状态数 × 单次工作量' : ('T(' + n + ') ' + (branches === 2 ? '≤ 2' : '= ') + 'T(' + next + ') + ' + notation(workload.time)))
    const prefix = half ? '每层将规模减半。' : '每层至少减去一个单位。'
    const explanation = cached ? '缓存复用相同输入的答案，每种规模只需完整计算一次。' :
      branches === 2 && !half ? '每层至多产生两次调用，调用树最多呈指数增长。这里给出上界，未必紧确。' :
        half && branches === 2 ? '每个问题递归两次，逐层合计所有子问题的工作量。' :
          half && !constant(workload.time) ? '将各层随规模缩小的工作量相加。' : '沿最深调用链，累加各层递归以外的工作。'
    return ['建立递推式', prefix + explanation, equation + ' → ' + notation(time)]
  })
  scope.note('space', first.node, [depth, workload.space], () => [
    '计算递归栈深度', (half ? '每次规模减半。' : '每次规模按固定步长缩小。') + '深度优先执行时只保留当前调用链，' +
    (half && !constant(workload.space) ? '各层临时存储随问题规模缩小，按层求和。' : '按栈深度累计同时存活的局部数据。') + (cached ? '还要保留已经计算的缓存条目。' : ''),
    '栈深 ' + notation(depth) + '，峰值 ' + notation(space)
  ])
  return work(time, space, workload.value)
}
