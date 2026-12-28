// Only the VS Code shell is substituted. Tests exercise the actual controller, runner and data model.
import type * as vscode from 'vscode'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Position } from '../src/model'
import { parse } from '../src/parse'
import { Project } from '../src/project'
import { TestController } from '../src/testing/controller'
import type { Suite } from '../src/testing/lab'

export const file = resolve('examples/testing/checkout.py')
export const uri = pathToFileURL(file).href
export const current = uri + '/quote'
export const source = readFileSync(file, 'utf8')
export const fromSource = (text: string) => new Project([parse({ path: 'checkout.py', root: 'testing', uri, text })])
type Message = { type: string; id: string; data?: Suite & { trusted: boolean; job?: object }; error?: string; prompt?: string }
function parseUri(value: string) {
  return { scheme: 'file', fsPath: fileURLToPath(value), toString: () => value }
}
export function harness(onMessage?: (msg: Message) => void) {
  const history: Message[] = []
  const jumps: Position[] = []
  const saved = new Map<string, unknown>()
  const prompts: string[] = []
  const previews: string[] = []
  const workspace = { project: fromSource(source) }
  const settings = {
    trusted: true, model: '', dirty: false, saveTo: '', cancelPick: false, delay: 0
  }
  const model = {
    name: '测试模型', vendor: 'local',
    sendRequest: async (messages: string[]) => {
      prompts.push(messages[0])
      async function* chunks() {
        yield settings.model.slice(0, 10)
        if (settings.delay) await new Promise(r => setTimeout(r, settings.delay))
        yield settings.model.slice(10)
      }
      return { text: chunks() }
    }
  }
  const api = {
    Uri: { parse: parseUri, file: (value: string) => parseUri(pathToFileURL(value).href) },
    workspace: {
      get isTrusted() { return settings.trusted },
      get textDocuments() { return [{ uri: parseUri(uri), isDirty: settings.dirty }] },
      getWorkspaceFolder: () => ({ uri: { fsPath: dirname(file) } }),
      getConfiguration: () => ({ get: (key: string, initial: unknown) => key === 'pythonPath' ? process.env.TEST_PYTHON : initial }),
      openTextDocument: async (input: { content: string }) => input
    },
    window: {
      showQuickPick: async (items: { label: string }[]) => settings.cancelPick ? undefined : items.find(i => i.label === 'quote_reference') || items[0],
      showTextDocument: async (doc: { content?: string }) => { if (doc.content) previews.push(doc.content) },
      showSaveDialog: async () => settings.saveTo ? parseUri(pathToFileURL(settings.saveTo).href) : undefined
    },
    lm: { selectChatModels: async () => settings.model ? [model] : [] },
    LanguageModelChatMessage: { User: (prompt: string) => prompt },
    CancellationTokenSource: class {
      token = { isCancellationRequested: false }
      cancel() { this.token.isCancellationRequested = true }
      dispose() { }
    }
  } as unknown as typeof vscode
  const context = {
    asAbsolutePath: (value: string) => resolve(value),
    workspaceState: {
      get: (key: string) => structuredClone(saved.get(key)),
      update: async (key: string, value: unknown) => { saved.set(key, structuredClone(value)) }
    }
  } as unknown as vscode.ExtensionContext
  const create = () => new TestController(context, workspace, api, m => {
    const msg = structuredClone(m) as Message
    history.push(msg)
    onMessage?.(msg)
  }, async p => { jumps.push(p) })
  const controller = create()
  return { controller, create, history, jumps, saved, workspace, settings, prompts, previews }
}
