import type { Parsed } from '../model'
import type { Project } from '../project'

// Workspace keeps Parsed objects for unchanged files. Remember only their identities,
// so an old test report does not keep a whole previous syntax tree alive.
export class TestSources {
  private links = new WeakMap<Project, Map<string, Set<string>>>()
  private versions = new WeakMap<Parsed, number>()
  private counter = 0

  scope(project: Project, uri: string) {
    let imports = this.links.get(project)
    if (!imports) {
      imports = new Map()
      for (const edge of project.edges) {
        const from = project.symbols.get(edge.source)?.uri
        const to = project.symbols.get(edge.target)?.uri
        if (!from || !to || from === to) continue
        if (!imports.has(from)) imports.set(from, new Set())
        imports.get(from)!.add(to)
      }
      this.links.set(project, imports)
    }
    const files = new Set([uri])
    const versions: number[] = []
    for (const key of files) {
      const file = project.files.get(key)
      if (!file) continue
      if (!this.versions.has(file)) this.versions.set(file, ++this.counter)
      versions.push(this.versions.get(file)!)
      for (const dependency of imports.get(key) || []) files.add(dependency)
    }
    return { files, version: versions.sort((a, b) => a - b).join(',') }
  }
}
