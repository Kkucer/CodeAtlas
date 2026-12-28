import type { Position } from '../model'
import type { Project } from '../project'
import { analyzeComplexity } from './analyzer'
import type { Metric, Summary } from './model'

// Only a summary crosses into the webview initially. A single explicit request
// owns the explanation and the corresponding source locations at a time.
export class ComplexitySession {
  private locations: Position[] = []
  private request = 0
  private ticket = 0
  project?: Project
  id?: string
  summary?: Summary

  open(project: Project, id?: string) {
    this.locations = []
    this.request = 0
    this.project = project
    this.id = id
    this.ticket++
    this.summary = id ? analyzeComplexity(project, id)?.summary : undefined
    return { type: 'summary', ticket: this.ticket, summary: this.summary }
  }

  valid(project: Project, ticket: number) {
    return project === this.project && ticket === this.ticket && !!this.id
  }

  explain(project: Project, ticket: number, request: number, metric: Metric | 'hide') {
    if (!this.valid(project, ticket) || !Number.isSafeInteger(request) || request <= this.request) return
    this.request = request
    this.locations = []
    if (metric !== 'time' && metric !== 'space') return
    const report = analyzeComplexity(project, this.id!, metric)
    if (!report?.explanation) return
    const { steps, conclusion, truncated } = report.explanation
    this.locations = steps.map(step => step.position)
    return {
      type: 'detail', ticket, request, metric, conclusion, truncated,
      dimensions: report.summary.dimensions,
      steps: steps.map(({ position, ...item }, index) => ({ ...item, index, line: position.line, file: project.files.get(position.uri)?.path }))
    }
  }

  location(project: Project, ticket: number, request: number, index: number) {
    return this.valid(project, ticket) && request === this.request && Number.isSafeInteger(index) ? this.locations[index] : undefined
  }
}
