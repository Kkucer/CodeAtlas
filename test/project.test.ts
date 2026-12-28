import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { parse } from '../src/parse'
import { Project } from '../src/project'
import { describeType, parameters, purpose } from '../src/explain'

function project(files: Record<string, string>) {
  return new Project(Object.entries(files).map(([path, text]) => parse({uri: path, root: 'test', path, text})))
}
const single = (text: string) => project({'main.py': text})
function symbol(p: Project, id: string) {
  const s = p.symbols.get(id)
  assert.ok(s, 'missing symbol: ' + id)
  return s
}
function type(p: Project, id: string) { return p.type(symbol(p, 'main.py/' + id)) }

test('示例项目解析继承、跨文件方法和属性赋值', () => {
  const p = project(Object.fromEntries(['main.py','pricing.py'].map(name => [name, readFileSync('examples/shop/' + name, 'utf8')])))
  assert.equal(type(p, 'receipt/total'), 'float')
  const method = symbol(p, 'pricing.py/Cart/checkout')
  assert.deepEqual(parameters(method).map(p => [p.name, p.value]), [['quantity','1']])
  assert.equal(method.doc, '结算指定数量的商品，返回含税总价。')
  assert.match(purpose(p, method), /调用 subtotal、total/)
  assert.equal(p.type(symbol(p,'pricing.py/Cart/price')), 'float')
  assert.ok(p.edges.some(e => e.target === 'pricing.py/Calculator/total' && e.source === method.id && e.relation === '调用'))
  assert.equal(p.references.get(method.id)?.[0].line, 7)
  assert.equal(p.graph(), p.graph())
})

test('嵌套函数、同名变量与光标位置', () => {
  const src = 'x = 2\ndef outer(x: str):\n    def inner():\n        return x\n    return inner()\nresult = outer("ok")'
  const p = single(src)
  assert.equal(type(p,'x'), 'int')
  assert.equal(type(p,'result'), 'str')
  const at = src.indexOf('x\n')
  assert.equal(p.hit('main.py', at)?.symbol.id, 'main.py/outer/x')
  assert.equal(p.current('main.py', at)?.name, 'inner')
  assert.equal(p.current('main.py', src.indexOf('return inner'))?.name, 'outer')
  assert.equal(p.current('main.py', src.indexOf('result'))?.name, 'result')
})

test('跨包导入别名、重新导出、链式调用和关键字参数', () => {
  const text = 'from .models import A as B\nimport pkg.models as m\nfrom pkg import A\nx = B().size(n=3)\ny = m.A().size()\nz = A().size()'
  const p = project({
    'pkg/__init__.py':'from .models import A',
    'pkg/models.py': 'class A:\n    def size(self, n: int=1): return n',
    'pkg/test.py': text
  })
  for (const id of ['x','y','z']) assert.equal(p.type(symbol(p,'pkg/test.py/' + id)), 'int')
  assert.equal(p.hit('pkg/test.py', text.indexOf('n=3'))?.symbol.id, 'pkg/models.py/A/size/n')
})

test('同名模块无法消歧时不猜测', () => {
  const p = project({'a/utils.py':'def f(): return 1','b/utils.py':'def f(): return 2','main.py':'from utils import f\nx = f()'})
  assert.equal(type(p,'x'), '')
  assert.equal(p.edges.length, 0)
})

test('Unicode、表情、CRLF、注释和文档字符串', () => {
  const src = '# 🏠\r\n标题 = "🌍"\r\ndef 消息(姓名: str):\r\n    """显示标题"""\r\n    return 标题 + 姓名\r\n'
  const p = single(src)
  const hit = p.hit('main.py', src.lastIndexOf('标题'))
  assert.equal(hit?.line, 5)
  assert.equal(hit?.symbol.line, 2)
  assert.equal(p.hit('main.py', src.indexOf('显示标题') + 2), undefined)
  assert.equal(type(p, '消息'), 'str')
  assert.match(describeType(p, symbol(p,'main.py/标题')), /字符串 · 推断/)
})

test('常用字面量、参数、算术、生成器和异步函数', () => {
  const p = single(`a, b = 1, False
c = d = "a"
e = [1, 2]
f = {"x": 1}
g = a / 2
h = {1, 2}
async def load(url: str, timeout=2, *args, **kwargs) -> bytes:
    return b"ok"
def stream():
    yield 1
def broken(x):
    return x.unknown()
`)
  for (const [id,t] of Object.entries({a:'int', b:'bool', c:'str', d:'str', e:'list', f:'dict', g:'float', h:'set',
    load:'bytes', 'load/timeout':'int','load/args':'tuple','load/kwargs':'dict',stream:'Generator', broken:''})) {
    assert.equal(type(p,id), t, id)
  }
})

test('global 与 nonlocal 写入指向正确的声明', () => {
  const src = 'x = 0\ndef f():\n    y = 1\n    def inner():\n        nonlocal y\n        global x\n        y += 1\n        x = y'
  const p = single(src)
  assert.equal(p.hit('main.py', src.lastIndexOf('x'))?.symbol.id,'main.py/x')
  assert.equal(p.hit('main.py', src.lastIndexOf('y'))?.symbol.id,'main.py/f/y')
})

test('容错解析、递归引用、互相导入', () => {
  const p = project({'a.py':'from b import x\ndef f(): return f()\nx = f()\ndef g(\n', 'b.py':'from a import x\nprint(x)'})
  assert.ok(p.files.get('a.py')?.incomplete)
  assert.equal(p.type(symbol(p,'a.py/f')), '')
  assert.ok(p.edges.some(e => e.source === 'a.py/f' && e.target === e.source))
  assert.doesNotThrow(() => p.graph())
})

test('实例、类型标注、super 和 self 方法', () => {
  const p = single(`class Parent:
    def run(self) -> int: return 3
class Child(Parent):
    def run(self): return super().run()
    def other(self): return self.run()
def run_it(obj: Child): return obj.other()
x = run_it(Child())`)
  assert.equal(type(p,'x'),'int')
  assert.ok(p.edges.some(e => e.source === 'main.py/Child/run' && e.target === 'main.py/Parent/run'))
})

test('推导式及生成器中局部名称不覆盖外部变量', () => {
  const src = 'x = "outer"\nxs = [x*2 for x in range(4)]\ny = sum(x for x in xs)\nz = x'
  const p = single(src)
  assert.equal(type(p,'z'), 'str')
  assert.equal(p.hit('main.py', src.indexOf('x*2'))?.symbol.from, src.indexOf('x in range'))
  assert.equal(p.hit('main.py', src.indexOf('x for'))?.symbol.from, src.indexOf('x in xs'))
  assert.equal(p.builtin('main.py', src.indexOf('sum'))?.name, 'sum')
})

test('lambda、可变参数与简单计算说明', () => {
  const p = single('scale = lambda a=3: a * 2\nx = scale()\ndef f(*args: int, **kw: str): pass\ny = 1, False\n(a, b) = y, 2')
  assert.equal(type(p,'x'), 'int')
  assert.equal(type(p,'f/args'), 'tuple[int, ...]')
  assert.equal(type(p,'f/kw'), 'dict[str, str]')
  assert.equal(type(p,'y'), 'tuple')
  assert.equal(type(p,'b'), 'int')
  assert.match(purpose(p,symbol(p,'main.py/scale')), /相乘/)
})

test('用户定义或导入的同名函数优先于内置函数', () => {
  for (const src of ['def len(x): return 12\nlen(x)', 'from external import len\nlen(x)']) {
    const p = single(src)
    assert.equal(p.builtin('main.py', src.lastIndexOf('len')), undefined)
  }
})
