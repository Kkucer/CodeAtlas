// Each term is a product of polynomial, logarithmic or exponential factors.
// A sum keeps incomparable terms, e.g. n + m. Null means that no bound is known.
type Term = Record<string, number>
export type Order = readonly Term[] | null
export const one: Order = [{}]
export const variable = (key: string): Order => [{ [key]: 1 }]

const nameOf = (key: string) => key.replace(/^(?:lg|exp):/, '')
function dominates(a: Term, b: Term) {
  for (const id of new Set(Object.keys(b).map(nameOf))) {
    for (const key of ['exp:' + id, id, 'lg:' + id]) {
      const d = (a[key] || 0) - (b[key] || 0)
      if (d < 0) return false
      if (d > 0) break
    }
  }
  return true
}

export function join(...costs: Order[]): Order {
  let terms: Term[] = []
  for (const cost of costs) {
    if (!cost) return null
    for (const next of cost) {
      if (terms.some(t => dominates(t, next))) continue
      terms = terms.filter(t => !dominates(next, t))
      terms.push(next)
      if (terms.length > 24) return null
    }
  }
  return terms.length ? terms : one
}

export function product(...factors: Order[]): Order {
  let result: Order = one
  for (const factor of factors) {
    if (!factor || !result) return null
    const terms: Term[] = []
    for (const a of result) for (const b of factor) {
      const term = { ...a }
      for (const [key, power] of Object.entries(b)) term[key] = (term[key] || 0) + power
      if (Object.keys(term).length > 16 || Object.values(term).some(p => p > 128)) return null
      terms.push(term)
    }
    result = join(terms)
  }
  return result
}

export function constant(value: Order) {
  return !!value && value.every(t => !Object.keys(t).length)
}

export function logOf(value: Order): Order {
  if (!value) return null
  if (constant(value)) return one
  const factors = value.flatMap(t => Object.keys(t))
  if (factors.some(k => k.includes(':'))) return null
  return join(...factors.map(k => variable('lg:' + k)))
}

export function single(cost: Order): string | undefined {
  if (cost?.length !== 1) return
  const keys = Object.keys(cost[0])
  if (keys.length === 1 && !keys[0].includes(':') && cost[0][keys[0]] === 1) return keys[0]
}

export function exponential(value: Order): Order {
  const id = single(value)
  return id ? variable('exp:' + id) : null
}

// Sum per-level costs for T(n) = children × T(n/2) + work(n).
export function halving(work: Order, scale: Order, children: 1 | 2): Order {
  const id = single(scale)
  if (!work || !id) return null
  const levels: Order[] = []
  for (const term of work) {
    const power = term[id] || 0
    if (term['exp:' + id]) return null
    if (power > children - 1) levels.push([term])
    else if (power === children - 1) levels.push(product([term], logOf(scale)))
    else {
      const other = { ...term }
      delete other['lg:' + id]
      levels.push(product([other], scale))
    }
  }
  return join(...levels)
}

const superscript = (n: number) => String(n).split('').map(d => '⁰¹²³⁴⁵⁶⁷⁸⁹'[Number(d)]).join('')

export function notation(value: Order, bigO = true): string {
  if (!value) return '暂无法确定'
  const first = (term: Term) => Math.min(...Object.keys(term).map(k => letters.indexOf(nameOf(k))))
  const parts = [...value].sort((a, b) => first(a) - first(b)).map(term => {
    const factors = Object.keys(term).sort((a, b) => {
      const rank = (k: string) => k.startsWith('exp:') ? 0 : k.startsWith('lg:') ? 2 : 1
      return rank(a) - rank(b) || letters.indexOf(nameOf(a)) - letters.indexOf(nameOf(b))
    })
    return factors.map(k => {
      const exponent = term[k] > 1 ? superscript(term[k]) : ''
      const id = nameOf(k)
      if (k.startsWith('lg:')) return 'log' + exponent + ' ' + id
      if (k.startsWith('exp:')) return id === 'n' && !exponent ? '2ⁿ' : '2^(' + (term[k] > 1 ? term[k] : '') + id + ')'
      return id + exponent
    }).join(' · ').replace(/ · log/g, ' log') || '1'
  })
  const body = parts.join(' + ')
  return bigO ? 'O(' + body + ')' : body
}

const letters = ['n', 'm', 'k', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z']
export interface Dimension { symbol: string; meaning: string }

export class Scales {
  private values = new Map<string, Dimension>()
  private reserved: Set<string>
  constructor(params: string[]) {
    this.reserved = new Set(params.filter(p => ['n', 'm', 'k'].includes(p)))
  }

  get(label: string, kind: 'size' | 'number' = 'size'): Order {
    const key = label + ':' + kind
    let d = this.values.get(key)
    if (!d) {
      const used = new Set([...this.values.values()].map(v => v.symbol))
      const prefer = kind === 'number' && this.reserved.has(label) && !used.has(label) ? label : undefined
      const symbol = prefer || letters.find(v => !used.has(v) && !this.reserved.has(v)) || 'n' + (used.size + 1)
      const meaning = kind === 'number' ? '参数 ' + label + ' 的取值' :
        label.endsWith('[*]') ? label.slice(0, -3) + ' 中单个元素的最大长度' : 'len(' + label + ')'
      d = { symbol, meaning }
      this.values.set(key, d)
    }
    return variable(d.symbol)
  }

  list(...orders: Order[]): Dimension[] {
    const used = new Set(orders.flatMap(o => o?.flatMap(t => Object.keys(t).map(nameOf)) || []))
    return [...this.values.values()].filter(d => used.has(d.symbol))
      .sort((a, b) => letters.indexOf(a.symbol) - letters.indexOf(b.symbol))
  }
}
