import { addUnique, generate, inputKey, inputOf, maxCases, Sample, Target, targetOf, validateSample } from './cases'
import { evaluate, Report, Result } from './runner'
import type { Project } from '../project'

export interface Suite {
  target: Target
  samples: Sample[]
  results: Array<Result | null>
  revision: number
  notice?: string
}

export function suiteFor(project: Project, id: string, saved?: Sample[]): Suite {
  const symbol = project.symbols.get(id)
  if (!symbol) throw Error('找不到测试目标，请重新选择。')
  const target = targetOf(project, symbol)
  return { target, samples: saved ?? generate(project, symbol), results: [], revision: 0 }
}

export function addSamples(suite: Suite, more: Sample[]) {
  const before = suite.samples.length
  const inputs = new Map(suite.samples.map(s => [inputKey(s), s]))
  let suggested = 0
  for (const item of more) {
    const existing = inputs.get(inputKey(item))
    if (item.proposal && existing && !existing.expected && !existing.proposal) {
      existing.proposal = item.proposal
      existing.proposalSource = item.proposalSource
      suggested++
    }
  }
  addUnique(suite.samples, more)
  const added = suite.samples.length - before
  const updates = []
  if (added) updates.push('新增 ' + added + ' 条用例')
  if (suggested) updates.push('为已有输入补充 ' + suggested + ' 条建议预期')
  if (suite.samples.length >= maxCases) updates.push('已达 ' + maxCases + ' 条上限')
  suite.notice = updates.length ? updates.join('，') + '。' : '已有相同输入，没有重复添加。'
}

export function saveSample(suite: Suite, raw: unknown, index?: number) {
  const next = validateSample(raw, '手动', suite.target.instance)
  if (index === undefined) {
    if (suite.samples.length >= maxCases) throw Error('已达用例数量上限。')
    suite.samples.push(next)
    return
  }
  const old = suite.samples[index]
  if (!old) throw Error('用例已更新，请重试。')
  const unchanged = JSON.stringify(inputOf(old)) === JSON.stringify(inputOf(next))
  if (unchanged) next.origin = old.origin
  suite.samples[index] = next
  const result = suite.results[index]
  suite.results[index] = result && unchanged ? evaluate(next, result) : null
}

export function confirmExpected(suite: Suite, index: number, mode: 'proposal' | 'actual') {
  const sample = suite.samples[index], result = suite.results[index]
  const check = mode === 'proposal' ? sample?.proposal : result?.actual
  if (!sample || !check || sample.expected) throw Error('没有可确认的预期值。')
  if (JSON.stringify(check).length > 8192) throw Error('结果太大，请手动填写较小的预期值。')
  sample.expected = check
  sample.source = mode === 'proposal' ? '已确认' : '快照'
  delete sample.proposal
  delete sample.proposalSource
  if (result) suite.results[index] = evaluate(sample, result)
}

export function recordResult(suite: Suite, index: number, report: Report, reference = false) {
  const item = suite.samples[index]
  if (reference) {
    if (report.problem || !report.actual || JSON.stringify(report.actual).length > 8192) {
      throw Error('参考函数未能提供可用结果。' + (report.problem || report.message || '请检查输出大小。'))
    }
    if (!item.expected) {
      item.expected = report.actual
      item.source = '参考'
      delete item.proposal
      delete item.proposalSource
      const previous = suite.results[index]
      if (previous) suite.results[index] = evaluate(item, previous)
    }
  } else suite.results[index] = evaluate(item, report)
}
