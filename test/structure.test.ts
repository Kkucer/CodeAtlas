import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { summarize } from '../src/architecture'
import { dataFlow } from '../src/dataflow'
import { parse } from '../src/parse'
import { Project } from '../src/project'
import { WorkflowBuilder, workflowOwner } from '../src/workflow'

function project(files: Record<string, string>) {
  return new Project(Object.entries(files).map(([path, text]) => parse({ path, uri: path, text, root: 'demo' })))
}
function flow(text: string) {
  const result = dataFlow(project({ 'demo.py': text }), 'demo.py/f')
  assert.ok(result)
  for (const [i, step] of result.steps.entries()) {
    assert.ok(step.inputs.every(k => Number.isInteger(k) && k >= 0 && k < i))
    assert.ok(step.to <= text.length && step.from < step.to)
  }
  return result.steps
}
test('项目概括以脚本入口、跨文件调用和模块文档为依据', () => {
  const p = project(Object.fromEntries(['pricing.py', 'main.py', 'orders.py'].map(path => [path, readFileSync('examples/shop/' + path, 'utf8')])))
  const overview = summarize(p)
  assert.match(overview.description, /3 个 Python 文件.*3 个类.*main\.py.*pricing\.py 被 2 个模块使用/)
  assert.deepEqual(overview.path.map(s => s.name), ['main.py', 'receipt', 'Cart.checkout', 'subtotal'])
  assert.ok(overview.path.every(s => p.symbols.has(s.id)))
  assert.match(overview.modules[0].text, /生成收据.*依赖 pricing.py/)
  assert.match(overview.modules[1].text, /商品价格计算/)
  const steps = dataFlow(p, 'pricing.py/Cart/checkout')!.steps
  assert.deepEqual(steps.filter(s => s.label === '调用').map(s => s.target), ['pricing.py/subtotal', 'pricing.py/Calculator/total'])
  assert.deepEqual(steps[2].inputs, [1, 0])
  assert.deepEqual(steps.at(-1)?.inputs, [4])
})
test('大项目优先展示入口和共享模块，循环引用不造成无限路径', () => {
  const files: Record<string, string> = {}
  for (let i = 0; i < 45; i++)files['f' + i + '.py'] = 'from shared import read\ndef f(): return read()'
  files['shared.py'] = 'from runner import main\ndef read(): return main()'
  files['runner.py'] = 'from shared import read\ndef main(): return read()\nif __name__ == "__main__": main()'
  files['decoy.py'] = '"""if __name__ == "__main__": fake()"""'
  const p = project(files)
  assert.deepEqual(p.graph().core.slice(0, 2), ['runner.py', 'shared.py'])
  assert.equal(p.graph().core.length, 8)
  assert.equal(p.graph().nodes.filter(s => s.kind === 'module').length, 48)
  const overview = summarize(p)
  assert.equal(overview.modules.length, 5)
  assert.deepEqual(overview.path.map(s => s.name), ['runner.py', 'main', 'read'])
  assert.deepEqual(summarize(project({})).path, [])
})
test('模块和顶层变量不触发执行流程，函数、方法与类内位置仍然可用', () => {
  const p = project({ 'demo.py': 'x = 3\nclass A:\n    def f(self,a):\n        return a' })
  const builder = new WorkflowBuilder(p)
  assert.equal(builder.build('demo.py'), undefined)
  assert.equal(workflowOwner(p.symbols.get('demo.py/x')), undefined)
  assert.equal(builder.build('demo.py/A')?.kind, 'class')
  assert.equal(builder.build('demo.py/A/f/a')?.id, 'demo.py/A/f')
})
test('分支汇合时保留各条可达路径的最后一次赋值，忽略已返回的分支', () => {
  const steps = flow('def f(ok):\n    x = int(input())\n    if ok:\n        x += 1\n    else:\n        x = 0\n    print(x)\n    return x')
  assert.deepEqual(steps.map(s => s.label), ['参数', '输入', '调用', '赋值', '更新', '赋值', '输出', '返回'])
  assert.deepEqual(steps.map(s => s.inputs), [[], [], [1], [2], [3], [], [4, 5], [4, 5]])
  const early = flow('def f(x):\n    if x:\n        x = 5\n        return x\n    return x\n    print(x)')
  assert.deepEqual(early.at(-1)?.inputs, [0])
  assert.equal(early.length, 4)
})
test('跟踪文件读取、迭代与容器更新，修改前的容器来源保持独立', () => {
  const steps = flow('def f(path):\n    items=[]\n    with open(path) as f:\n        for row in f:\n            items.append(int(row))\n    return items')
  assert.deepEqual(steps.map(s => s.label), ['参数', '赋值', '输入', '绑定资源', '取元素', '调用', '更新容器', '返回'])
  assert.deepEqual(steps.map(s => s.inputs), [[], [], [0], [2], [3], [4], [1, 5], [1, 6]])
})
test('同名变量、解包交换、推导式和嵌套定义的作用域分开', () => {
  const steps = flow('def f(x,y):\n    def hidden(z): return z\n    a,b=x,y\n    a,b=b,a\n    out=[str(x) for x in a]\n    return x,out')
  assert.deepEqual(steps[4].inputs, [3])
  assert.deepEqual(steps[5].inputs, [2])
  assert.deepEqual(steps[6].inputs, [4])
  assert.deepEqual(steps[7].inputs, [6])
  assert.deepEqual(steps.at(-1)?.inputs, [0, 8])
  assert.ok(!steps.some(s => s.code.includes('hidden')))
})
test('数据流只分析选定的作用域，位置指向对应代码，超大函数有截断提示', () => {
  const text = 'from util import scale as convert\nx = input()\ndef f(a): return convert(a)\nprint(x)'
  const p = project({ 'demo.py': text, 'util.py': 'def scale(x): return x * 2' })
  assert.deepEqual(dataFlow(p, 'demo.py')?.steps.map(s => s.label), ['输入', '赋值', '输出'])
  assert.equal(dataFlow(p, 'missing'), undefined)
  const step = dataFlow(p, 'demo.py/f')!.steps[1]
  assert.equal(step.target, 'util.py/scale')
  assert.equal(text.slice(step.from, step.to), 'convert(a)')
  const huge = dataFlow(project({ 'demo.py': 'def f(x):\n' + '    x+=1\n'.repeat(260) }), 'demo.py/f')!
  assert.ok(huge.truncated)
  assert.equal(huge.steps.length, 240)
})
