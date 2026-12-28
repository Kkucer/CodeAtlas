import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from '../src/parse'
import { Project } from '../src/project'
import { analyzeComplexity } from '../src/complexity/analyzer'
import { ComplexitySession } from '../src/complexity/session'
import { exponential, halving, join, logOf, notation, one, product, variable } from '../src/complexity/orders'
import type { Metric } from '../src/complexity/model'

const examples = readFileSync('examples/complexity/algorithms.py', 'utf8')
const id = 'main.py/f'
function model(text: string, external: Record<string, string> = {}) {
  const files = { 'main.py': text, ...external }
  return new Project(Object.entries(files).map(([path, text]) => parse({ uri: path, path, text, root: 'root' })))
}
function result(text: string, target = 'f', metric?: Metric, external?: Record<string, string>) {
  const p = model(text, external)
  const report = analyzeComplexity(p, 'main.py/' + target, metric)
  assert.ok(report, 'function found in ' + text)
  return report
}
const check = (text: string, time: string, space: string, name = 'f') => {
  const basic = result(text, name)
  assert.equal(Object.hasOwn(basic, 'explanation'), false)
  assert.deepEqual([basic.summary.time, basic.summary.space], [time, space], name + ' in ' + text.slice(0, 120))
  for (const metric of ['time', 'space'] as const) {
    const { summary, explanation } = result(text, name, metric)
    assert.equal(explanation!.metric, metric)
    assert.ok(explanation!.steps.length >= 1)
    assert.deepEqual([summary.time, summary.space], [time, space])
    for (const item of explanation!.steps) {
      const pos = item.position
      assert.ok(item.code.length)
      assert.equal(pos.line, text.slice(0, pos.from).split('\n').length)
      assert.equal(text.slice(pos.from, pos.to).slice(0, 135), item.code.slice(0, 135))
    }
  }
}

test('只移除受支配的项，不把不同输入混成同一规模', () => {
  const n = variable('n'), m = variable('m')
  assert.equal(notation(join(one, n, m)), 'O(n + m)')
  assert.equal(notation(product(n, n)), 'O(n²)')
  assert.equal(notation(product(n, n, n)), 'O(n³)')
  assert.equal(notation(join(product(n, m), n, m)), 'O(n · m)')
  assert.equal(notation(join(product(n, n), product(n, logOf(n)))), 'O(n²)')
  assert.equal(notation(halving(n, n, 2)), 'O(n log n)')
  assert.equal(notation(halving(n, n, 1)), 'O(n)')
  assert.equal(notation(join(exponential(n), product(n, n, n))), 'O(2ⁿ)')
  assert.equal(notation(product(null, one)), '暂无法确定')
})

test('默认只返回复杂度结论和输入规模，按请求只生成指定维度', () => {
  const p = model(examples)
  const target = 'main.py/collect_matches'
  const initial = analyzeComplexity(p, target)!
  assert.deepEqual(Object.keys(initial), ['summary'])
  assert.deepEqual(Object.keys(initial.summary).sort(), ['dimensions', 'file', 'id', 'line', 'name', 'space', 'time'])
  assert.deepEqual(initial.summary.dimensions.map(d => d.meaning), ['len(rows)', 'rows 中单个元素的最大长度'])
  assert.doesNotMatch(JSON.stringify(initial), /append|reason|equation|推导|解释/)
  const time = analyzeComplexity(p, target, 'time')!.explanation!
  const space = analyzeComplexity(p, target, 'space')!.explanation!
  assert.equal(time.metric, 'time')
  assert.equal(space.metric, 'space')
  assert.match(time.steps.at(-1)!.equation!, /O\(n\) × O\(m\) → O\(n · m\)/)
  assert.match(space.steps[0].equation!, /O\(n\) × O\(m\) × O\(1\)/)
  assert.equal(space.steps[0].code, 'matches.append(value)')
  assert.equal(analyzeComplexity(p, 'main.py'), undefined)
})

test('同一面板只保留用户当前展开的推导，编辑、收起或过期请求令旧跳转失效', () => {
  const session = new ComplexitySession()
  const p = model(examples), other = model(examples)
  const open = session.open(p, 'main.py/collect_matches')
  assert.deepEqual(Object.keys(open), ['type', 'ticket', 'summary'])
  assert.equal(session.location(p, open.ticket, 0, 0), undefined)
  const first = session.explain(p, open.ticket, 1, 'time')!
  assert.ok(first.steps.every(s => !Object.hasOwn(s, 'position')))
  assert.equal(session.location(p, open.ticket, 1, 0)?.line, 9)
  assert.equal(session.explain(p, open.ticket, 1, 'space'), undefined)
  const second = session.explain(p, open.ticket, 2, 'space')!
  assert.equal(second.metric, 'space')
  assert.equal(session.location(p, open.ticket, 1, 0), undefined)
  assert.equal(session.location(other, open.ticket, 2, 0), undefined)
  assert.equal(session.location(p, open.ticket, 2, -1), undefined)
  assert.equal(session.explain(p, open.ticket, 3, 'hide'), undefined)
  assert.equal(session.location(p, open.ticket, 2, 0), undefined)
  const changed = session.open(other, 'main.py/count_matches')
  assert.notEqual(changed.ticket, open.ticket)
  assert.equal(session.explain(other, open.ticket, 4, 'time'), undefined)
  assert.equal(session.location(other, changed.ticket, 0, 0), undefined)
})

test('同样的嵌套遍历，收集结果和只计数的空间不同', () => {
  check(examples, 'O(n · m)', 'O(n · m)', 'collect_matches')
  check(examples, 'O(n · m)', 'O(1)', 'count_matches')
  check(examples, 'O(n log n)', 'O(n)', 'sorted_squares')
  check(examples, 'O(log n)', 'O(1)', 'binary_search')
  check(examples, 'O(2ⁿ)', 'O(n)', 'fibonacci')
  const report = result(examples, 'sorted_squares', 'time')
  assert.match(report.explanation!.steps[0].code, /value \* value for value in values/)
  assert.match(report.explanation!.steps.at(-1)!.equation!, /O\(n\) \+ O\(n log n\) → O\(n log n\)/)
})

test('常量、固定循环、嵌套定义、注释、文档及不可达代码', () => {
  check('def f(x): return len(x)', 'O(1)', 'O(1)')
  check('def f(x):\n    for i in range(50): x+=1\n    return x', 'O(1)', 'O(1)')
  check('def f(a):\n    """for i in a: sorted(a)"""\n    def inner(): return sorted(a)\n    return 1  # sorted(a)\n    unreachable(a)', 'O(1)', 'O(1)')
  check('def f(data):\n    for x in data:\n        return x\n    return None', 'O(1)', 'O(1)')
  check('f = lambda data: len(data)', 'O(1)', 'O(1)')
})

test('顺序、独立规模、嵌套循环以及输入的算术上界', () => {
  check('def f(xs,ys):\n    for x in xs: print(x)\n    for y in ys: print(y)', 'O(n + m)', 'O(1)')
  check('def f(n):\n    for i in range(n):\n        for j in range(i, n): print(i+j)', 'O(n²)', 'O(1)')
  check('def f(n):\n    for i in range(n*n):\n        for k in range(n): print(k)', 'O(n³)', 'O(1)')
  check('def f(xs):\n    for i,x in enumerate(xs):\n        for j in range(i): print(j)', 'O(n²)', 'O(1)')
  check('def f(xs,ys): return [(x,y) for x in xs for y in ys]', 'O(n · m)', 'O(n · m)')
})

test('临时分配按峰值，跨轮累积的结果按总量', () => {
  check('def f(n,m):\n    for i in range(n):\n        temp=[0]*m', 'O(n · m)', 'O(m)')
  check('def f(n,m):\n    out=[]\n    for i in range(n):\n        row=[]\n        for j in range(m): row.append(0)\n        out.append(row)\n    return out', 'O(n · m)', 'O(n · m)')
  check('def f(n,m): return [[0]*m for i in range(n)]', 'O(n · m)', 'O(n · m)')
  check('def f(n,m): return [[0]*m]*n', 'O(n + m)', 'O(n + m)')
  check('def f(a):\n    seen={}\n    for v in a: seen[v]=1\n    return seen', 'O(n)', 'O(n)')
  check('def f(a):\n    out=[]\n    for v in a: out.extend(a)\n    return out', 'O(n²)', 'O(n²)')
})

test('切片、排序、哈希和线性成员查找', () => {
  check('def f(a): return a[::-1]', 'O(n)', 'O(n)')
  check('def f(a): return a[:3]', 'O(1)', 'O(1)')
  check('def f(a):\n    a.sort(reverse=True)\n    return a', 'O(n log n)', 'O(n)')
  check('def f(a): return sorted(a,key=lambda pair:pair[0])', 'O(n log n)', 'O(n)')
  check('def f(xs,ys): return [x for x in xs if x in ys]', 'O(n · m)', 'O(n)')
  check('def f(xs,ys):\n    seen=set(ys)\n    return [x for x in xs if x in seen]', 'O(n + m)', 'O(n + m)')
  check('def f(xs): return {v:xs.count(v) for v in xs}', 'O(n²)', 'O(n)')
  check('def f(xs):\n    for i in range(len(xs)): xs.pop(0)', 'O(n²)', 'O(1)')
})

test('惰性消耗与完整结果列表分别计算', () => {
  check('def f(xs): return sum(x*x for x in xs)', 'O(n)', 'O(1)')
  check('def f(xs): return sum([x*x for x in xs])', 'O(n)', 'O(n)')
  check('def f(n): return range(n)', 'O(1)', 'O(1)')
  check('def f(n): return list(range(n))', 'O(n)', 'O(n)')
  check('def f(xs):\n    for x in xs: yield x', 'O(n)', 'O(1)')
})

test('固定步长与倍增、减半循环，未知条件不猜上界', () => {
  check('def f(n):\n    i=0\n    while i<n: i+=2', 'O(n)', 'O(1)')
  check('def f(n):\n    i=1\n    while i<n: i*=2', 'O(log n)', 'O(1)')
  check('def f(n):\n    while n>0: n=n//2', 'O(log n)', 'O(1)')
  check('def f(n):\n    i=1\n    while i<n:\n        for j in range(n): print(j)\n        i*=2', 'O(n log n)', 'O(1)')
  check('def f(n):\n    while n>1: n+=1', '暂无法确定', 'O(1)')
  check('def f(n):\n    while n>1: pass', '暂无法确定', 'O(1)')
  check('def f(n):\n    a=[]\n    while n>1: a.append(n)', '暂无法确定', '暂无法确定')
})

test('递归区分调用总量与峰值栈深，覆盖缓存与切片', () => {
  check('def f(n): return 1 if n<2 else n*f(n-1)', 'O(n)', 'O(n)')
  check('def f(n): return 0 if n<=1 else 1+f(n//2)', 'O(log n)', 'O(log n)')
  check('def f(xs): return 0 if not xs else xs[0]+f(xs[1:])', 'O(n²)', 'O(n²)')
  check('def f(xs):\n    if len(xs)<2: return xs\n    mid=len(xs)//2\n    return f(xs[:mid])+f(xs[mid:])', 'O(n log n)', 'O(n)')
  check('from functools import cache\n@cache\ndef f(n): return n if n<2 else f(n-1)+f(n-2)', 'O(n)', 'O(n)')
  check('def f(n): return f(n)', '暂无法确定', '暂无法确定')
  check('def f(n): return g(n)\ndef g(n): return f(n)', '暂无法确定', '暂无法确定')
})

test('项目函数、同名内置遮蔽、类方法和跨文件跳转', () => {
  check('def sorted(xs): return 0\ndef f(xs): return sorted(xs)', 'O(1)', 'O(1)')
  check('class A:\n    def f(self,xs): return self.count(xs)\n    def count(self,seq): return sum(seq)', 'O(n)', 'O(1)', 'A/f')
  const text = 'from helpers import total\ndef f(a,b):\n    for x in a: total(b)'
  const { summary, explanation } = result(text, 'f', 'time', { 'helpers.py': 'def total(values): return sum(values)' })
  assert.equal(summary.time, 'O(n · m)')
  assert.equal(explanation?.steps[0].position.uri, 'helpers.py')
  assert.match(explanation!.steps[1].title, /total/)
  check('def f(a): return other_library(a)', '暂无法确定', '暂无法确定')
  check('def f(a):\n    for x in a:\n        y = (', '暂无法确定', '暂无法确定')
})

test('循环中查找已有结果，生成器只在消费时计算遍历开销', () => {
  check('def f(xs):\n    out=[]\n    for x in xs:\n        if x not in out: out.append(x)\n    return out', 'O(n²)', 'O(n)')
  check('def f(xs):\n    out=[]\n    for x in xs: out=out+[x]\n    return out', 'O(n²)', 'O(n)')
  const lazy = result('def f(xs): return (x*x for x in xs)', 'f', 'time')
  assert.equal(lazy.summary.time, 'O(1)')
  assert.doesNotMatch(JSON.stringify(lazy.explanation), /O\(n\)/)
  check('def f(n): return sum(1 for i in range(2**n))', 'O(2ⁿ)', 'O(1)')
})
