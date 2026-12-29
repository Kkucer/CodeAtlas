import { coreModules } from './architecture'
import { builtins } from './builtins'
import { ancestor, Edge, Expr, Graph, label, Parsed, Position, Relation, SymbolInfo, testable, Use } from './model'

export interface Hit extends Position { symbol: SymbolInfo; relation?: Relation }
export interface Reference extends Position { scope: SymbolInfo; relation: Relation }

function moduleName(file: Parsed) {
  return file.path.replace(/\.pyw?$/, '').replace(/\/__init__$/, '').replaceAll('/', '.')
}
function absoluteName(file: Parsed, name: string) {
  const level = name.match(/^\.+/)?.[0].length || 0
  if (!level) return name
  const parent = file.path.split('/').slice(0, -level)
  return [...parent, name.slice(level)].filter(Boolean).join('.')
}

export class Project {
  readonly files = new Map<string, Parsed>()
  readonly symbols = new Map<string, SymbolInfo>()
  readonly references = new Map<string, Reference[]>()
  readonly hits = new Map<string, Hit[]>()
  readonly edges: Edge[] = []
  private readonly bases = new Map<SymbolInfo, SymbolInfo[]>()
  private readonly modules = new Map<string, SymbolInfo>()
  private readonly suffixes = new Map<string, SymbolInfo | null>()
  private readonly types = new Map<SymbolInfo, string>()
  private readonly resolving = new Set<SymbolInfo>()
  private readonly edgeKeys = new Set<string>()
  private graphCache?: Graph

  constructor(files: Iterable<Parsed>) {
    for (const file of files) {
      this.files.set(file.uri, file)
      this.hits.set(file.uri, [])
      const name = moduleName(file)
      this.modules.set(file.root + ':' + name, file.module)
      const parts = name.split('.')
      for (let i = 0; i < parts.length; i++) {
        const key = file.root + ':' + parts.slice(i).join('.')
        this.suffixes.set(key, this.suffixes.has(key) ? null : file.module)
      }
      for (const symbol of file.symbols) {
        this.symbols.set(symbol.id, symbol)
        if (symbol.kind !== 'module') this.hits.get(file.uri)!.push({
          uri: symbol.uri, from: symbol.from, to: symbol.to, line: symbol.line, symbol
        })
      }
    }
    for (const file of this.files.values()) {
      for (const ref of file.uses) {
        if (ref.relation !== '继承' || ref.initializer?.kind !== 'class') continue
        const base = this.resolve(ref.scope, ref.path)
        if (base?.kind !== 'class') continue
        const list = this.bases.get(ref.initializer) || []
        list.push(base)
        this.bases.set(ref.initializer, list)
      }
    }
    for (const file of this.files.values()) {
      for (const ref of file.uses) this.link(file, ref)
      this.hits.get(file.uri)!.sort((a, b) => a.from - b.from)
    }
  }

  private imported(file: Parsed, name: string, depth: number): SymbolInfo | undefined {
    if (depth > 15) return
    const full = absoluteName(file, name)
    const parts = full.split('.')
    for (let i = parts.length; i >= 1; i--) {
      const key = file.root + ':' + parts.slice(0, i).join('.')
      const mod = this.modules.get(key) || (!name.startsWith('.') && this.suffixes.get(key))
      if (!mod) continue
      if (i === parts.length) return mod
      const member = mod.names.get(parts[i])
      if (member) return this.follow(member, parts.slice(i + 1), depth + 1)
      const alias = mod.imports.get(parts[i])
      if (alias) {
        const value = this.imported(this.files.get(mod.uri)!, alias, depth + 1)
        return this.follow(value, parts.slice(i + 1), depth + 1)
      }
      return
    }
  }

  private resolve(scope: SymbolInfo, path: string[], depth = 0): SymbolInfo | undefined {
    const [first, ...rest] = path
    if (!first || depth > 16) return
    const file = this.files.get(scope.uri)!
    if (first === 'super' && rest[0] === '()') {
      const owner = ancestor(scope, 'class')
      if (owner) return this.follow(this.bases.get(owner)?.[0], rest.slice(1), depth + 1)
    }
    for (let cur: SymbolInfo | undefined = scope; cur; cur = cur.parent) {
      if (cur.kind === 'class' && cur !== scope) continue
      if (scope.globals.has(first) && cur.kind !== 'module') continue
      const local = cur.names.get(first)
      if (local) return this.follow(local, rest, depth + 1)
      const alias = cur.imports.get(first)
      if (alias) {
        // A namespace package may have no __init__.py, so resolve the longest module prefix.
        const stop = rest.indexOf('()')
        const parts = stop === -1 ? rest : rest.slice(0, stop)
        const target = this.imported(file, [alias, ...parts].join('.'), depth + 1)
        return this.follow(target, rest.slice(parts.length), depth + 1)
      }
    }
  }

  member(cls: SymbolInfo, name: string, seen = new Set<SymbolInfo>()): SymbolInfo | undefined {
    if (seen.has(cls) || seen.size > 32) return
    seen.add(cls)
    const local = cls.names.get(name)
    if (local) return local
    for (const base of this.bases.get(cls) || []) {
      const inherited = this.member(base, name, seen)
      if (inherited) return inherited
    }
  }

  private follow(value: SymbolInfo | undefined, path: string[], depth: number) {
    for (const name of path) {
      if (!value || depth > 16) return
      if (name === '()' && value.kind === 'class') continue
      if (value.kind !== 'class' && value.kind !== 'module') {
        const cls = this.instance(value, depth + 1)
        if (!cls) return
        value = cls
        if (name === '()') continue
      }
      value = this.member(value, name)
    }
    return value
  }

  private instance(s: SymbolInfo, depth: number): SymbolInfo | undefined {
    if (depth > 16) return
    if (s.kind === 'parameter' && ['self', 'cls'].includes(s.name)) return ancestor(s, 'class')
    const scope = s.parent!
    const declared = s.annotation || (s.iterable && this.type(s))
    if (declared) {
      const type = declared.replace(/['"]/g, '').replace(/^Optional\[(.*)\]$/, '$1').split('|')[0].trim()
      if (type === 'Self') return ancestor(s, 'class')
      const target = this.resolve(scope, type.replace(/\[.*\]$/, '').split('.'), depth + 1)
      if (target?.kind === 'class') return target
    }
    const expr = s.kind === 'function' ? s.returns[0] : s.expression
    if (!expr?.path?.length) return
    const target = this.resolve(s.kind === 'function' ? s : s.expressionScope || scope, expr.path, depth + 1)
    if (target?.kind === 'class') return target
    if (target) return this.instance(target, depth + 1)
  }

  private edge(source: SymbolInfo, target: SymbolInfo, relation: Relation) {
    if (source === target && relation !== '调用') return
    if (target.kind === 'parameter' && ['self', 'cls'].includes(target.name)) return
    const key = JSON.stringify([source.id, target.id, relation])
    if (this.edgeKeys.has(key)) return
    this.edgeKeys.add(key)
    this.edges.push({ source: source.id, target: target.id, relation })
  }

  private link(file: Parsed, ref: Use) {
    let target = ref.direct || (ref.imported ? this.imported(file, ref.imported, 0) : this.resolve(ref.scope, ref.path))
    if (ref.keyword && target) {
      const fn = target.kind === 'class' ? this.member(target, '__init__') : target
      target = fn?.children.find(c => c.kind === 'parameter' && c.name === ref.keyword)
    }
    if (!target) return
    const { uri, from, to, line, relation, scope, initializer } = ref
    const pos = { uri, from, to, line }
    this.hits.get(uri)!.push({ ...pos, symbol: target, relation })
    const refs = this.references.get(target.id) || []
    refs.push({ ...pos, scope, relation })
    this.references.set(target.id, refs)
    if (ref.keyword) return
    if (initializer) this.edge(initializer, target, relation)
    if (!initializer || (scope.kind === 'function' && ['field', 'variable'].includes(initializer.kind))) {
      this.edge(scope, target, relation)
    }
  }

  builtin(uri: string, offset: number) {
    const ref = this.files.get(uri)?.uses.find(r => r.from <= offset && offset <= r.to &&
      r.relation === '调用' && r.path.length === 1 && !r.keyword)
    if (!ref) return
    const name = ref.path[0]
    for (let s: SymbolInfo | undefined = ref.scope; s; s = s.parent) {
      if (s.imports.has(name) || s.names.has(name)) return
    }
    const info = builtins.get(name)
    if (info) return { name, info, from: ref.from, to: ref.to }
  }

  hit(uri: string, offset: number): Hit | undefined {
    const hits = this.hits.get(uri) || []
    let lo = 0, hi = hits.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (hits[mid].from <= offset) lo = mid + 1
      else hi = mid
    }
    const found = hits[lo - 1]
    if (found && offset <= found.to) return found
  }

  current(uri: string, offset: number) {
    const file = this.files.get(uri)
    if (!file) return
    let active = file.module
    for (const s of file.symbols) {
      if ((s.kind === 'function' || s.kind === 'class') &&
          s.bounds.from <= offset && (offset < s.bounds.to ||
          (offset === s.bounds.to && offset === file.text.length && !file.text.endsWith('\n')))) active = s
    }
    const hit = this.hit(uri, offset)
    if (active.kind !== 'function' && hit && !hit.relation) return hit.symbol
    return active
  }

  private infer(scope: SymbolInfo, expr?: Expr): string {
    if (!expr) return ''
    if (expr.type) return expr.type
    if (expr.path?.length) {
      const target = this.resolve(scope, expr.path)
      if (target) {
        if (target.kind === 'function' && !expr.call) return 'Callable'
        return this.type(target)
      }
      if (expr.call && expr.path.length === 1) return builtins.get(expr.path[0])?.[2] || ''
    }
    if (expr.parts) {
      const [a, b] = expr.parts.map(part => this.infer(scope, part))
      if (!a || !b) return ''
      if (expr.op === 'if' || expr.op === 'or' || expr.op === 'and') return a === b ? a : a + ' | ' + b
      if ([a, b].every(t => ['int', 'float'].includes(t))) {
        return expr.op === '/' || [a, b].includes('float') ? 'float' : 'int'
      }
      if (expr.op === '+' && a === b && ['str', 'list', 'tuple'].includes(a)) return a
      if (expr.op === '*' && [a,b].includes('int')) return [a,b].find(t => ['str','list','tuple'].includes(t)) || ''
    }
    return ''
  }

  type(s: SymbolInfo): string {
    if (s.prefix === '*') return s.annotation ? 'tuple[' + s.annotation + ', ...]' : 'tuple'
    if (s.prefix === '**') return s.annotation ? 'dict[str, ' + s.annotation + ']' : 'dict'
    if (s.annotation) return s.annotation
    if (s.kind === 'class') return s.name
    if (s.kind === 'module') return 'module'
    if (s.generator) return s.async ? 'AsyncGenerator' : 'Generator'
    if (s.kind === 'parameter' && ['self', 'cls'].includes(s.name)) return ancestor(s, 'class')?.name || ''
    if (this.types.has(s)) return this.types.get(s)!
    if (this.resolving.has(s) || this.resolving.size > 24) return ''
    this.resolving.add(s)
    let type: string
    if (s.kind === 'function') {
      const values = s.returns.map(expr => this.infer(s, expr))
      type = values.length ? (values.every(Boolean) ? [...new Set(values)].join(' | ') : '') : 'None'
    } else if (s.iterable) {
      const container = this.infer(s.parent!, s.iterable)
      const match = /^(?:(?:typing|collections\.abc)\.)?(?:list|List|set|Set|Iterable|Iterator|Sequence|AsyncIterable|AsyncIterator)\[(.+)\]$/.exec(container)
      type = match?.[1] || (container === 'range' ? 'int' : container === 'str' ? 'str' : '')
    } else type = this.infer(s.expressionScope || s.parent!, s.expression)
    this.resolving.delete(s)
    this.types.set(s, type.slice(0, 240))
    return this.types.get(s)!
  }

  graph(): Graph {
    return this.graphCache ??= {
      nodes: [...this.symbols.values()].map(s => ({
        id: s.id, name: s.name, parent: s.parent?.id, kind: s.kind, file: this.files.get(s.uri)!.path,
        line: s.line, detail: s.signature || [label(s), this.type(s)].filter(Boolean).join(' · '),
        testable: testable(s) || undefined
      })),
      edges: this.edges, core: coreModules(this)
    }
  }
}
