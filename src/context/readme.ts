export interface Readme {
  goals: string[]
  requirements: string[]
  done: string[]
  todo: string[]
}

function prose(s: string) {
  return s.replace(/!\[[^\]]*]\([^)]*\)/g, '').replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, '').replace(/[*\x60]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 180)
}

// Restrict extraction to project descriptions, requirements and checklists.
// In particular, example checkboxes inside fenced code are not project tasks.
export function readme(text: string): Readme {
  const result: Readme = { goals: [], requirements: [], done: [], todo: [] }
  let section: 'goals' | 'requirements' | 'skip' = 'goals'
  let fence = '', title = '', explicit = false
  for (const line of text.slice(0, 48000).split(/\r?\n/)) {
    const trimmed = line.trim()
    const marker = trimmed.match(/^(~{3,}|\x60{3,})/)?.[1]
    if (marker) { if (!fence) fence = marker; else if (marker.startsWith(fence)) fence = ''; continue }
    if (fence || !trimmed || /^\s{4}|^\t|^\s*(?:[>|\[]|!\[|<!--|---|<)/.test(line)) continue
    const heading = trimmed.match(/^(#{1,6})\s+(.+)/)
    if (heading) {
      const name = prose(heading[2])
      if (heading[1] === '#' && !title) { title = name; continue }
      if (/目标|项目介绍|简介|概述|项目说明|overview|goals?|objectives?|purpose|about/i.test(name)) {
        if (!explicit) result.goals = []
        explicit = true
        section = 'goals'
      } else if (/需求|功能|验收|requirements|features|specification|acceptance criteria/i.test(name)) section = 'requirements'
      else section = 'skip'
      continue
    }
    const check = trimmed.match(/^[-*+]\s+\[([ xX])\]\s+(.+)/)
    const value = prose(check ? check[2] : trimmed.replace(/^(?:[-*+]|\d+[.)])\s+/, ''))
    if (!value || /(?:password|api[_ -]?key|access[_ -]?token)\s*[:=]/i.test(value)) continue
    if (check) {
      const list = check[1] === ' ' ? result.todo : result.done
      if (list.length < 16) list.push(value)
    } else if (section !== 'skip' && result[section].length < (section === 'goals' ? 2 : 8)) result[section].push(value)
  }
  if (!result.goals.length && title) result.goals.push(title)
  return result
}
