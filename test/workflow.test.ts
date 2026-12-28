import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parse } from '../src/parse'
import { Project } from '../src/project'
import { Step, WorkflowBuilder, workflowOwner } from '../src/workflow'

function build(text: string, name = 'f', other: Record<string,string> = {}) {
  const files = { 'demo.py': text, ...other }
  const project = new Project(Object.entries(files).map(([path, text]) => parse({ uri: path, root: 'demo', path, text })))
  const builder = new WorkflowBuilder(project)
  const workflow = builder.build('demo.py/' + name)
  assert.ok(workflow, 'no workflow for ' + name)
  const section = workflow.sections[0]
  return { project, builder, workflow, section, steps:section?.steps }
}

function flat(steps: Step[]): Step[] {
  return steps.flatMap(s => [s, ...(s.lanes || []).flatMap(lane => flat(lane.steps))])
}

test('流程按源码顺序排列，早退和抛错的分支不串到下一步', () => {
  const { steps, section } = build(`def f(x):
    """测试分支"""
    if x > 0:
        return x
        unreachable()
    # 分支之间的注释
    elif x == 0:
        raise ValueError("零")
    else:
        x *= -1
    return x
    unreachable()`)
  assert.equal(section.doc, '测试分支')
  assert.deepEqual(steps.map(s=>s.kind),['branch','return'])
  assert.deepEqual(steps[0].lanes?.map(l=>l.label),['成立','否则若 x == 0','否则'])
  assert.deepEqual(steps[0].lanes?.map(l=>l.steps[0].closes),[true,true,false])
  assert.equal(steps[0].lanes?.[1].header?.line,7)
  assert.equal(steps[0].lanes?.[1].steps[0].kind,'raise')
  assert.equal(flat(steps).some(s=>s.code.includes('unreachable')), false)
  assert.equal(section.end,undefined)
})

test('多行与同一行多条语句可逐个定位，字符串和注释不生成虚假调用', () => {
  const src = 'def f():\r\n    # if ignored: fake()\r\n    文本 = "😊"; print(文本)\r\n    return (\r\n        文本 + "!"\r\n    )'
  const {builder, steps} = build(src)
  assert.deepEqual(steps.map(s=>s.line),[3,3,4])
  assert.deepEqual(steps.map(s=>s.endLine),[3,3,6])
  assert.deepEqual(builder.positions.map(p=>src.slice(p.from,p.to)),['文本 = "😊"', 'print(文本)', 'return (\r\n        文本 + "!"\r\n    )'])
})

test('完整的 if/else 都返回，不再绘制后续的不可达步骤', () => {
  const {steps,section} = build('def f(x):\n    if x: return 1\n    else: return 0\n    y = 2')
  assert.equal(steps.length,1)
  assert.equal(steps[0].closes,true)
  assert.equal(section.end,undefined)
})

test('循环的 continue、break、自然结束与 else 分开表示', () => {
  const { steps } = build(`def f(seq):
    for item in seq:
        if item < 0: continue
        if item > 10: break
        print(item)
    else:
        return False
    return True`)
  assert.deepEqual(steps.map(s => s.kind), ['loop','return'])
  assert.equal(steps[0].lanes?.[0].repeat,true)
  assert.equal(steps[0].lanes?.[1].header?.code,'else')
  assert.deepEqual(flat(steps).map(s => s.kind),['loop','branch','continue','branch','break','call','return','return'])
  const infinite = build('def f():\n    while True:\n        tick()\n    return 1')
  assert.equal(infinite.steps.length, 1)
  assert.equal(infinite.steps[0].lanes?.length,1)
  assert.equal(infinite.section.end,undefined)
})

test('match 识别守卫、兜底与未匹配路径', () => {
  const {steps} = build('def f(x):\n    match x:\n        case 1: return "a"\n        case n if n > 1: return "b"\n        case _: return "c"')
  assert.deepEqual(steps[0].lanes?.map(l=>l.label),['1','n if n > 1','其他情况'])
  assert.equal(steps[0].closes,true)
  const partial = build('def f(x):\n    match x:\n        case 1: return 1')
  assert.equal(partial.steps[0].lanes?.at(-1)?.label,'未匹配')
  assert.equal(partial.section.end,'返回 None')
})

test('异常分支、无异常的 else 和始终执行的 finally', () => {
  const {steps} = build(`def f():
    try:
        x = read()
    except IOError as e:
        raise
    else:
        save(x)
    finally:
        close()
    return x`)
  assert.deepEqual(steps.map(s=>s.kind),['guard','cleanup','return'])
  assert.deepEqual(steps[0].lanes?.map(l=>l.label),['尝试执行','捕获 IOError as e'])
  assert.equal(steps[0].lanes?.[0].steps[1].label,'无异常时')
  assert.equal(steps[1].lanes?.[0].steps[0].code,'close()')
  const early = build('def f():\n    try: return 1\n    finally: close()\n    unreachable()')
  assert.deepEqual(early.steps.map(s=>s.kind),['guard','cleanup'])
  assert.equal(early.section.end,undefined)
})

test('异步、上下文和生成器的暂停不是退出', () => {
  const {steps,section} = build(`async def f(items):
    async with session() as client:
        async for x in items:
            value = await client.get(x)
            yield transform(value)
    await flush()`)
  assert.deepEqual(flat(steps).map(s=>s.kind),['scope','loop','await','yield','await'])
  assert.equal(section.end,'生成结束')
})

test('以类为入口时区分类体、继承的构造方法和彼此独立的方法', () => {
  const {workflow, builder} = build(`from base import Base
class Child(Base):
    rate = 2
    def run(self, value):
        return self.scale(value)
    @staticmethod
    def scale(value):
        return value * 2`, 'Child', {'base.py': 'class Base:\n    def __init__(self): self.name = "x"'})
  assert.deepEqual(workflow.sections.map(s => [s.category,s.name]), [
    ['class','Child'],['construct','__init__'],['method','run'],['method','scale']
  ])
  assert.equal(workflow.sections[1].inherited,'Base')
  assert.equal(builder.positions[workflow.sections[1].steps[0].index].uri, 'base.py')
  assert.equal(workflow.sections[0].steps.length,1)
  assert.equal(workflow.sections[2].steps[0].links[0].id,'demo.py/Child/scale')
  assert.equal(workflow.bases[0].id, 'base.py/Base')
})

test('嵌套函数的定义与执行分离，支持跨文件别名、递归和返回值内的调用', () => {
  const {steps, builder, project} = build(`from lib import helper as h
def f(x):
    def inner(y):
        return h(y)
    return inner(x) if x > 0 else f(x+1)`, 'f', {'lib.py':'def helper(a): return a'})
  assert.equal(steps[0].kind, 'define')
  assert.equal(steps[0].links[0].id,'demo.py/f/inner')
  assert.equal(steps[1].lanes?.[0].steps[0].links[0].id,'demo.py/f/inner')
  assert.equal(steps[1].lanes?.[1].steps[0].links[0].id,'demo.py/f')
  assert.equal(workflowOwner(project.symbols.get('demo.py/f/inner/y'))?.name, 'inner')
  const inner = builder.build('demo.py/f/inner')!
  assert.equal(inner.sections[0].steps[0].links[0].id,'lib.py/helper')
  assert.equal(builder.build('unknown'),undefined)
})

test('lambda 条件表达式、断言和未写完的代码', () => {
  const f = build('f = lambda x: x if x else 0')
  assert.equal(f.steps[0].kind,'branch')
  assert.equal(f.steps[0].lanes?.[1].steps[0].code,'0')
  const a = build('def f(x):\n    assert x\n    return x')
  assert.equal(a.steps[0].lanes?.[1].steps[0].kind,'raise')
  const w = build('def f(x):\n    if x:\n        ')
  assert.ok(w.workflow.incomplete)
})

test('长流程有明确的截断提示，不伪造结尾', () => {
  const {workflow,section} = build('def f():\n' + '    pass\n'.repeat(1300))
  assert.ok(workflow.truncated)
  assert.equal(section.end,undefined)
  assert.equal(section.steps.length,1200)
})

test('容器标注中的元素类型可用于继续追踪循环内的方法调用', () => {
  const source = 'class Item:\n    def run(self): return 1\ndef f(items: list[Item]):\n    for item in items:\n        item.run()'
  const { project, steps } = build(source)
  assert.equal(steps[0].lanes?.[0].steps[0].links[0].id,'demo.py/Item/run')
  assert.equal(project.current('demo.py', source.length)?.name,'f')
})
