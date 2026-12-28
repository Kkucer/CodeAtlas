import { label, SymbolInfo } from './model'
import { Project } from './project'

const types: Record<string, string> = {
  str: '字符串', int: '整数', float: '浮点数', bool: '布尔值', list: '列表', tuple: '元组',
  dict: '字典', set: '集合', None: '空值', bytes: '字节串', complex: '复数', Callable: '可调用对象',
  Generator: '生成器', AsyncGenerator: '异步生成器', range: '整数序列', Any: '任意类型'
}

export function describeType(project: Project, s: SymbolInfo) {
  const type = project.type(s)
  if (!type) return '暂时无法确定'
  const base = type.split('[')[0]
  const text = Object.hasOwn(types, base) ? types[base] : ''
  const inferred = !s.annotation && !s.prefix && !['class', 'module'].includes(s.kind)
  return [type, text, inferred ? '推断' : ''].filter(Boolean).join(' · ')
}

export function parameters(s: SymbolInfo) {
  const fn = s.kind === 'class' ? s.names.get('__init__') : s
  return fn?.children.filter(c => c.kind === 'parameter' &&
    !(fn.parent?.kind === 'class' && ['self','cls'].includes(c.name))) || []
}

function names(items: string[]) {
  return [...new Set(items)].slice(0, 3).join('、')
}

export function purpose(project: Project, s: SymbolInfo): string {
  const owner = s.parent
  const refs = project.references.get(s.id) || []
  const readers = names(refs.filter(r => r.scope.kind === 'function' && r.relation === '读取').map(r => r.scope.name))
  switch (s.kind) {
    case 'module': return '这个文件包含 ' + s.children.length + ' 个顶层定义。'
    case 'class': {
      const fields = names(s.children.filter(c => c.kind === 'field').map(c => c.name))
      const methods = names(s.children.filter(c => c.kind === 'function' && !c.name.startsWith('_')).map(c => c.name))
      return [fields && '用 ' + fields + ' 保存对象的状态。', methods && '提供 ' + methods + ' 方法。']
        .filter(Boolean).join('') || '用于创建 ' + s.name + ' 类型的对象。'
    }
    case 'function': {
      if (s.name === '__init__' && owner?.kind === 'class') return '创建 ' + owner.name + ' 对象时，负责设置初始状态。'
      const calls = names(project.edges.filter(e => e.source === s.id && e.relation === '调用' && e.target !== s.id)
        .map(e => project.symbols.get(e.target)!.name))
      const args = names(parameters(s).map(p => p.name))
      const parts: string[] = []
      if (args) parts.push('接收 ' + args)
      if (calls) parts.push('调用 ' + calls)
      const result = project.type(s)
      if (s.generator) parts.push('逐个生成结果')
      else if (s.calculation && s.returns.length === 1) parts.push(s.calculation)
      else if (result === 'None') parts.push('不返回有效值')
      else if (result) parts.push('返回' + (Object.hasOwn(types, result) ? types[result] : ' ' + result + ' 类型的结果'))
      else if (s.returns.length) parts.push('将计算结果返回给调用方')
      return (s.async ? '异步执行，' : '') + (parts.join('，') || '执行 ' + s.name + ' 中的操作') + '。'
    }
    case 'parameter':
      if (s.name === 'self' && owner?.parent?.kind === 'class') return '指向正在调用这个方法的 ' + owner.parent.name + ' 实例。'
      if (s.name === 'cls' && owner?.parent?.kind === 'class') return '指向调用这个类方法的类本身。'
      if (s.prefix) return '收集传给 ' + owner!.name + ' 的额外' + (s.prefix === '*' ? '位置参数。' : '关键字参数。')
      return '调用 ' + owner!.name + ' 时传入的' + (s.value ? '可选' : '') + '参数。'
    case 'field': case 'variable': {
      const where = s.kind === 'field' ? owner!.name + ' 的属性' :
        owner?.kind === 'function' ? owner.name + ' 中的局部变量' : '模块级' + label(s)
      const expr = s.expression
      const source = expr?.call && expr.path?.length ? '保存 ' + expr.path.join('.').replaceAll('.()', '()') + ' 的调用结果。'
        : expr?.path?.length ? '取自 ' + expr.path.join('.') + '。' : ''
      return where + '。' + source + (readers ? '由 ' + readers + ' 读取。' : '')
    }
  }
}
