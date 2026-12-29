import { createHash } from 'node:crypto'
import { Parsed, SymbolInfo } from '../model'
import type { Project } from '../project'
import { qualified } from './facts'

// Store positions and a short line fingerprint, not a copy of the user's code.
export interface Place {
  uri: string
  path: string
  line: number
  column: number
  name?: string
  relative?: number
  mark?: string
}
export interface Activity { at: Place; time: number }

function lineText(file: Parsed, line: number) {
  return file.text.slice(file.starts[line - 1], file.starts[line]).replace(/[\r\n]+$/, '')
}
function fingerprint(line: string) {
  return line.trim() ? createHash('sha256').update(line.trim()).digest('hex').slice(0, 20) : undefined
}
function clamp(n: number, max: number) {
  return Number.isSafeInteger(n) ? Math.min(max, Math.max(0, n)) : 0
}
export function symbolPlace(file: Parsed, s: SymbolInfo): Place {
  return {
    uri: file.uri, path: file.path, line: s.line, column: s.from - file.starts[s.line - 1],
    name: s.kind === 'module' ? undefined : qualified(s), relative: 0
  }
}

export function capture(project: Project, uri: string, line: number, column = 0): Place | undefined {
  const file = project.files.get(uri)
  if (!file) return
  line = 1 + clamp(line - 1, file.starts.length - 1)
  const text = lineText(file, line)
  column = clamp(column, text.length)
  let s = project.current(uri, file.starts[line - 1] + column)
  while (s && !['function', 'class'].includes(s.kind)) s = s.parent
  return {
    uri, path: file.path, line, column, mark: fingerprint(text),
    name: s ? qualified(s) : undefined, relative: s ? line - s.line : undefined
  }
}

export function relocate(file: Parsed, at: Place) {
  const matching = at.name ? file.symbols.filter(s => s.name === at.name!.split('.').at(-1) && qualified(s) === at.name) : []
  const candidate = matching.sort((a, b) => Math.abs(a.line - at.line) - Math.abs(b.line - at.line))[0]
  const predicted = candidate ? candidate.line + (at.relative || 0) : at.line
  let line = 1 + clamp(predicted - 1, file.starts.length - 1)
  if (at.mark) {
    // Prefer the same statement within its original function after reformatting
    // or insertions. Repeated lines use the nearest matching occurrence.
    const matches = (n: number) => n >= 1 && n <= file.starts.length &&
      (!candidate || (file.starts[n - 1] < candidate.bounds.to && n >= candidate.line)) &&
      fingerprint(lineText(file, n)) === at.mark
    for (let delta = 0; delta <= 160; delta++) {
      if (matches(predicted + delta)) { line = predicted + delta; break }
      if (delta && matches(predicted - delta)) { line = predicted - delta; break }
    }
  }
  if (candidate && file.starts[line - 1] >= candidate.bounds.to) line = candidate.line
  const column = clamp(at.column, lineText(file, line).length)
  return { line, column, offset: file.starts[line - 1] + column }
}

export function recent(list: Activity[], activity: Activity) {
  const key = (p: Place) => [p.uri, p.name || p.line].join('\n')
  return [activity, ...list.filter(entry => key(entry.at) !== key(activity.at))].slice(0, 12)
}
