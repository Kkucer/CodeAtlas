import { parser } from '@lezer/python'
import type { SyntaxNode as Node } from '@lezer/common'
import { ancestor, Expr, Kind, lineAt, Parsed, Relation, Source, SymbolInfo, Use } from './model'

export function children(n: Node | null): Node[] {
  const result: Node[] = []
  for (let c = n?.firstChild; c; c = c.nextSibling) {
    if (c.name !== 'Comment') result.push(c)
  }
  return result
}

export function declaration(file: Parsed, symbol: SymbolInfo): Node | undefined {
  if (symbol.kind === 'module') return file.tree.topNode
  let n: Node | null = file.tree.resolveInner(symbol.from, 1)
  while (n) {
    if (n.name === 'FunctionDefinition' || n.name === 'ClassDefinition') return n
    if (n.name === 'AssignStatement') {
      let value = n.lastChild
      while (value?.name === 'ParenthesizedExpression') value = value.firstChild?.nextSibling || null
      if (value?.name === 'LambdaExpression') return value
    }
    n = n.parent
  }
}

function groups(nodes: Node[], separator = ',') {
  const result: Node[][] = [[]]
  for (const n of nodes) {
    if (n.name === separator) result.push([])
    else if (!['(', ')', '[', ']'].includes(n.name)) result[result.length - 1].push(n)
  }
  return result.filter(g => g.length)
}

const literals: Record<string, string> = {
  Boolean: 'bool', None: 'None', FormatString: 'str', ContinuedString: 'str',
  ArrayExpression: 'list', ArrayComprehensionExpression: 'list', DictionaryExpression: 'dict',
  DictionaryComprehensionExpression: 'dict', SetExpression: 'set', SetComprehensionExpression: 'set',
  TupleExpression: 'tuple', LambdaExpression: 'Callable', ComprehensionExpression: 'Generator'
}

export function parse(source: Source): Parsed {
  const { uri, text } = source
  const tree = parser.parse(text)
  const symbols: SymbolInfo[] = []
  const uses: Use[] = []
  const bindings: Map<string, SymbolInfo>[] = []
  const starts = [0]
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  function position(n: Node) {
    return { uri, from: n.from, to: n.to, line: lineAt(starts, n.from) }
  }
  function raw(n?: Node | null) { return n ? text.slice(n.from, n.to) : '' }
  function compact(n?: Node | null) { return raw(n).replace(/\s+/g, ' ').trim().slice(0, 240) }
  function annotation(n?: Node | null) { return compact(n).replace(/^(?:->|:)\s*/, '') || undefined }
  function define(kind: Kind, n: Node, parent?: SymbolInfo, body = n, temporary = false): SymbolInfo {
    const name = parent ? raw(n) : source.path
    const key = parent ? parent.id + '/' + name : uri
    const id = temporary || parent?.names.has(name) ? key + '#' + n.from : key
    const s: SymbolInfo = {
      ...position(n), id, name, kind, parent,
      bounds: { from: body.from, to: body.to }, children: [], names: new Map(),
      imports: new Map(), returns: [], globals: new Set(), nonlocals: new Set()
    }
    if (parent) {
      if (!temporary) parent.names.set(name, s)
      parent.children.push(s)
    } else s.to = 0
    symbols.push(s)
    return s
  }

  const mod = define('module', tree.topNode)
  function path(n?: Node | null, depth = 0): string[] {
    if (!n || depth > 24) return []
    if (n.name === 'VariableName') return [raw(n)]
    if (n.name === 'CallExpression') {
      const base = path(n.firstChild, depth + 1)
      return base.length ? [...base, '()'] : []
    }
    if (n.name === 'MemberExpression' && n.lastChild?.name === 'PropertyName') {
      const base = path(n.firstChild, depth + 1)
      return base.length ? [...base, raw(n.lastChild)] : []
    }
    // A generic constructor such as Box[str]() calls Box. Ordinary indexed
    // reads, including heap[i], must not acquire the container's class.
    if (n.name === 'MemberExpression' && n.lastChild?.name === 'Subscript' && n.parent?.name === 'CallExpression') {
      const base = path(n.firstChild, depth + 1)
      if (/^[A-Z]/.test(base.at(-1) || '')) return base
    }
    if (n.name === 'ParenthesizedExpression') return path(n.firstChild?.nextSibling, depth + 1)
    return []
  }

  function expression(n?: Node | null, depth = 0): Expr {
    if (!n) return { type: 'None' }
    if (depth > 14) return {}
    const sub = (node?: Node | null) => expression(node, depth + 1)
    if (literals[n.name]) return { type: literals[n.name] }
    switch (n.name) {
      case 'String': return { type: /^[br]*b/i.test(raw(n)) ? 'bytes' : 'str' }
      case 'Number': return { type: /j$/i.test(raw(n)) ? 'complex' :
        !/^0x/i.test(raw(n)) && /[.e]/i.test(raw(n)) ? 'float' : 'int' }
      case 'UnaryExpression': return raw(n.firstChild) === 'not' ? { type: 'bool' } : sub(n.lastChild)
      case 'AwaitExpression': return sub(n.lastChild)
      case 'ParenthesizedExpression': return sub(n.firstChild?.nextSibling)
      case 'ConditionalExpression': return { op: 'if', parts: [sub(n.firstChild), sub(n.lastChild)] }
      case 'BinaryExpression': {
        const op = n.firstChild?.nextSibling
        if (op?.name === 'CompareOp' || ['is', 'in', 'not'].includes(raw(op))) return { type: 'bool' }
        return { op: raw(op), parts: [sub(n.firstChild), sub(n.lastChild)] }
      }
      case 'CallExpression': return { path: path(n.firstChild), call: true }
      default: return { path: path(n) }
    }
  }

  function use(n: Node, scope: SymbolInfo, relation: Relation, extra: Partial<Use> = {}) {
    const ref: Use = { ...position(n), scope, relation, path: path(n), ...extra }
    if (!ref.direct && !ref.keyword && !ref.imported && ref.path.length === 1) {
      for (let i = bindings.length - 1; i >= 0; i--) {
        ref.direct = bindings[i].get(ref.path[0])
        if (ref.direct) break
      }
    }
    if (ref.path.length || ref.direct || ref.imported) uses.push(ref)
  }
  function docstring(body: Node) {
    const first = children(body).find(n => n.name !== ':')
    if (first?.name !== 'ExpressionStatement' || first.firstChild?.name !== 'String') return
    return raw(first.firstChild).replace(/^[ru]*(?:"""|'''|"|')/i, '').replace(/(?:"""|'''|"|')$/, '')
      .trim().slice(0, 2048)
  }
  mod.doc = docstring(tree.topNode)

  function readImport(n: Node, scope: SymbolInfo) {
    const list = children(n)
    const idx = list.findIndex(c => c.name === 'import')
    if (idx < 0) return
    let base = list.slice(1, idx).map(raw).join('')
    if (base && !base.endsWith('.')) base += '.'
    for (const group of groups(list.slice(idx + 1))) {
      const as = group.findIndex(c => c.name === 'as')
      const original = as < 0 ? group : group.slice(0, as)
      const imported = base + original.map(raw).join('')
      const alias = as < 0 ? group[0] : group[as + 1]
      if (!alias || alias.name !== 'VariableName') continue
      scope.imports.set(raw(alias), as < 0 && !base ? raw(alias) : imported)
      use(original[original.length - 1], scope, '导入', { imported })
      if (as >= 0) use(alias, scope, '导入', { imported })
    }
  }

  function bind(target: Node, scope: SymbolInfo, value?: Node, type?: Node): SymbolInfo | undefined {
    let owner = scope, token = target
    if (target.name === 'MemberExpression') {
      const parts = path(target)
      const cls = ancestor(scope, 'class')
      if (!cls || parts.length !== 2 || !['self', 'cls'].includes(parts[0])) {
        walk(target, scope, '写入')
        return
      }
      owner = cls
      token = target.lastChild!
      walk(target.firstChild!, scope)
    } else if (target.name !== 'VariableName') {
      if (['TupleExpression', 'ArrayExpression', 'ParenthesizedExpression'].includes(target.name)) {
        for (const child of children(target)) if (!['(', ')', '[', ']', ','].includes(child.name)) bind(child, scope)
      }
      return
    }
    const name = raw(token)
    if (owner.globals.has(name)) owner = mod
    if (owner.nonlocals.has(name)) {
      use(token, scope, '写入')
      return
    }
    let symbol = owner.names.get(name)
    if (!symbol) {
      symbol = define(owner.kind === 'class' ? 'field' : 'variable', token, owner)
      symbol.value = compact(value)
      if (value) {
        symbol.expression = expression(value)
        symbol.expressionScope = scope
      }
    } else use(token, scope, '写入', { direct: symbol })
    if (owner !== scope && symbol.from === token.from) use(token, scope, '写入', { direct: symbol })
    if (type) symbol.annotation = annotation(type)
    return symbol
  }

  function definition(n: Node, scope: SymbolInfo) {
    const name = n.getChild('VariableName'), body = n.getChild('Body')
    if (!name || !body) return
    const cls = n.name === 'ClassDefinition'
    const s = define(cls ? 'class' : 'function', name, scope, n)
    s.doc = docstring(body)
    s.signature = text.slice(n.from, body.from).replace(/\s+/g, ' ').trim().slice(0, 500)
    s.async = !!n.getChild('async')
    if (n.parent?.name === 'DecoratedStatement') {
      s.bounds.from = n.parent.from
      for (const dec of n.parent.getChildren('Decorator')) {
        const decorator = raw(dec).match(/^@\s*(?:[\w.]+\.)?(\w+)/)?.[1]
        if (decorator === 'staticmethod') s.binding = 'static'
        if (decorator === 'classmethod') s.binding = 'class'
        if (decorator && ['property','cached_property','setter','getter','deleter'].includes(decorator)) s.binding = 'property'
        for (const child of children(dec)) walk(child, scope, '装饰', s)
      }
    }
    if (cls) {
      for (const base of children(n.getChild('ArgList'))) walk(base, scope, '继承', s)
    } else {
      for (const group of groups(children(n.getChild('ParamList')))) {
        const param = group.find(c => c.name === 'VariableName')
        if (!param) continue
        const p = define('parameter', param, s)
        p.prefix = ['*', '**'].includes(group[0].name) ? raw(group[0]) : ''
        const type = group.find(c => c.name === 'TypeDef')
        p.annotation = annotation(type)
        if (type) walk(type, scope, '类型', s)
        const eq = group.findIndex(c => c.name === 'AssignOp')
        if (eq >= 0 && group[eq + 1]) {
          const value = group[eq + 1]
          p.value = compact(value)
          p.expression = expression(value)
          p.expressionScope = scope
          walk(value, scope, '读取', s)
        }
      }
      const ret = n.getChild('TypeDef')
      s.annotation = annotation(ret)
      if (ret) walk(ret, scope, '类型', s)
    }
    walk(body, s)
  }

  // Comprehension names shadow outer variables only inside this expression.
  function comprehension(list: Node[], scope: SymbolInfo, initializer?: SymbolInfo) {
    const locals = new Map<string, SymbolInfo>()
    bindings.push(locals)
    const start = list.findIndex(c => c.name === 'for')
    for (let i = start; i < list.length; i++) {
      if (list[i].name !== 'for') {
        walk(list[i], scope, '读取', initializer)
        continue
      }
      const targets: Node[] = []
      while (++i < list.length && list[i].name !== 'in') {
        if (list[i].name === 'VariableName') targets.push(list[i])
      }
      if (list[i + 1]) walk(list[++i], scope, '读取', initializer)
      for (const target of targets) {
        locals.set(raw(target), define('variable', target, scope, target, true))
      }
    }
    for (const child of list.slice(0, start)) walk(child, scope, '读取', initializer)
    bindings.pop()
  }

  function calculation(n?: Node) {
    if (n?.name !== 'BinaryExpression' || !n.firstChild || !n.lastChild || n.to - n.from > 60) return
    const a = compact(n.firstChild), b = compact(n.lastChild)
    switch (raw(n.firstChild.nextSibling)) {
      case '+': return '返回 ' + a + ' 与 ' + b + ' 相加的结果'
      case '-': return '返回 ' + a + ' 减去 ' + b + ' 的结果'
      case '*': return '返回 ' + a + ' 与 ' + b + ' 相乘的结果'
      case '/': return '返回 ' + a + ' 除以 ' + b + ' 的结果'
      case '%': return '返回 ' + a + ' 除以 ' + b + ' 的余数'
      case '==': return '判断 ' + a + ' 与 ' + b + ' 是否相等'
      case '>': return '判断 ' + a + ' 是否大于 ' + b
      case '<': return '判断 ' + a + ' 是否小于 ' + b
      case 'in': return '判断 ' + b + ' 中是否包含 ' + a
    }
  }

  function walk(n: Node, scope: SymbolInfo, role: Relation = '读取', initializer?: SymbolInfo) {
    const list = children(n)
    if (n.name.endsWith('ComprehensionExpression') && n.getChild('for')) return comprehension(list, scope, initializer)
    switch (n.name) {
      case 'LambdaExpression': {
        const assigned = initializer?.expression?.type === 'Callable' && initializer.kind === 'variable'
        const owner = assigned ? initializer : scope
        if (assigned) {
          owner.kind = 'function'
          owner.bounds = { from: owner.from, to: n.to }
          owner.signature = owner.name + ' = ' + compact(n)
          owner.returns.push(expression(n.lastChild))
          owner.calculation = calculation(n.lastChild || undefined)
        }
        const locals = new Map<string, SymbolInfo>()
        for (const group of groups(children(n.getChild('ParamList')))) {
          const token = group.find(c => c.name === 'VariableName')
          if (!token) continue
          const param = define(assigned ? 'parameter' : 'variable', token, owner, token, !assigned)
          locals.set(raw(token), param)
          const val = token.nextSibling?.name === 'AssignOp' && token.nextSibling.nextSibling
          if (val) {
            param.value = compact(val)
            param.expression = expression(val)
            param.expressionScope = scope
            walk(val, scope)
          }
        }
        bindings.push(locals)
        if (n.lastChild) walk(n.lastChild, owner)
        bindings.pop()
        return
      }
      case 'DecoratedStatement':
        for (const child of list) if (child.name !== 'Decorator') walk(child, scope)
        return
      case 'FunctionDefinition': case 'ClassDefinition': return definition(n, scope)
      case 'ImportStatement': return readImport(n, scope)
      case 'ScopeStatement':
        for (const token of n.getChildren('VariableName')) {
          (n.getChild('global') ? scope.globals : scope.nonlocals).add(raw(token))
          use(token, scope, '读取')
        }
        return
      case 'AssignStatement': case 'NamedExpression': {
        const parts = groups(list, 'AssignOp')
        const values = n.getChild('AssignOp') ? parts.pop() || [] : []
        const tuple = values[0]?.name === 'TupleExpression' ? children(values[0]) : values
        const items = groups(tuple)
        const owners: SymbolInfo[] = []
        for (const part of parts) {
          const targets = groups(part[0]?.name === 'TupleExpression' ? children(part[0]) : part)
          targets.forEach(([token, type], index) => {
            const value = targets.length > 1 ? items[index]?.[0] : values[0]
            const s = bind(token, scope, value, type)
            if (s) {
              owners.push(s)
              if (targets.length === 1 && values.some(v => v.name === ',') && s.from === token.from) {
                s.expression = { type: 'tuple' }
                s.value = text.slice(values[0].from, values[values.length - 1].to).slice(0, 240)
              }
            }
            if (type) walk(type, scope, '类型', s)
          })
        }
        if (owners.length > 1 && owners.length === items.length) {
          items.forEach((item, i) => item.forEach(v => walk(v, scope, '读取', owners[i])))
        } else for (const v of values) walk(v, scope, '读取', owners[0])
        return
      }
      case 'UpdateStatement':
        if (list[0]) walk(list[0], scope, '写入')
        for (const v of list.slice(2)) walk(v, scope)
        return
      case 'ForStatement': {
        const idx = list.findIndex(c => c.name === 'in')
        if (idx < 0) return
        const targets = list.slice(0, idx).filter(c => !['for', 'async', ','].includes(c.name))
        for (const token of targets) {
          const item = bind(token, scope)
          if (item && item.from === token.from && targets.length === 1 && list[idx + 1]) {
            item.iterable = expression(list[idx + 1])
          }
        }
        for (const child of list.slice(idx + 1)) walk(child, scope)
        return
      }
      case 'WithStatement': case 'TryStatement':
        list.forEach((child, i) => list[i - 1]?.name === 'as' ? bind(child, scope) : walk(child, scope))
        return
      case 'ReturnStatement':
        scope.calculation = calculation(list[1])
        scope.returns.push(list.length > 2 && n.getChild(',') ? { type: 'tuple' } : expression(list[1]))
        break
      case 'YieldStatement': case 'YieldExpression': scope.generator = true; break
      case 'TypeDef': role = '类型'; break
      case 'CallExpression': {
        if (list[0]) walk(list[0], scope, '调用', initializer)
        const params = children(n.getChild('ArgList'))
        if (params.some(c => c.name === 'for')) return comprehension(params, scope, initializer)
        const args = groups(params)
        for (const group of args) {
          const keyword = group[1]?.name === 'AssignOp'
          if (keyword) use(group[0], scope, '读取', { path: path(list[0]), keyword: raw(group[0]) })
          for (const child of group.slice(keyword ? 2 : 0)) walk(child, scope, '读取', initializer)
        }
        return
      }
      case 'MemberExpression':
        if (n.lastChild?.name === 'PropertyName') {
          walk(list[0], scope, '读取', initializer)
          use(n.lastChild, scope, role, { path: path(n), initializer })
          return
        }
        if (role === '调用' && n.lastChild?.name === 'Subscript' && path(n).length) {
          walk(list[0], scope, '调用', initializer)
          walk(n.lastChild, scope, '类型', initializer)
          return
        }
        break
      case 'VariableName': use(n, scope, role, { initializer }); return
    }
    for (const child of list) walk(child, scope, role, initializer)
  }
  walk(tree.topNode, mod)
  let incomplete = false
  tree.iterate({ enter(node) { if (node.type.isError) incomplete = true; return !incomplete } })
  return { ...source, tree, starts, module: mod, symbols, uses, incomplete }
}
