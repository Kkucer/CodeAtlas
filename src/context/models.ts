import type * as vscode from 'vscode'
import { randomUUID } from 'node:crypto'
import { ChatApi, completion, endpoint, ModelError } from './api'

const secret = 'codeAtlas.contextModel.v1'
const permission = 'contextModel.auto'
type Profile = { id: string; type: 'vscode'; model: string } | ({ id: string; type: 'api' } & ChatApi)
export const configureAI = 'codeAtlas.configureContextAI'

export class ContextModels implements vscode.Disposable {
  private command: vscode.Disposable
  constructor(private context: Pick<vscode.ExtensionContext, 'secrets' | 'workspaceState'>, private api: typeof vscode, private send = fetch) {
    this.command = this.api.commands.registerCommand(configureAI, () => this.configure())
  }
  dispose() { this.command.dispose() }
  get automatic() { return !!this.context.workspaceState.get(permission) }

  private async profile(): Promise<Profile | undefined> {
    const data = await this.context.secrets.get(secret)
    if (!data) return
    const saved = JSON.parse(data)
    if (saved?.id && saved.model && ['vscode', 'api'].includes(saved.type)) return saved
  }

  private async choose(placeholder: string, token?: vscode.CancellationToken) {
    const models = await this.api.lm?.selectChatModels?.() || []
    if (!models.length) throw new ModelError('没有可用的 VS Code 模型。可通过「配置模型 API」连接其他服务。')
    if (token?.isCancellationRequested) return
    const selected = await this.api.window.showQuickPick(models.map(model => ({ label: model.name, description: model.vendor, model })),
      { placeHolder: placeholder }, token)
    return selected?.model
  }

  private async configure() {
    if (!this.api.workspace.isTrusted) {
      void this.api.window.showInformationMessage('请先信任当前工作区，再配置模型。')
      return
    }
    try {
      const old = await this.profile()
      const choices = [
        { label: '配置兼容 OpenAI 的 API', id: 'api', description: 'Chat Completions' },
        { label: '使用 VS Code 聊天模型', id: 'vscode', description: '选择已安装的模型' }
      ]
      if (old) choices.push({ label: '清除模型设置和密钥', id: 'remove', description: '恢复为每次手动选择' })
      const picked = await this.api.window.showQuickPick(choices, { placeHolder: '为中文题意和开发回顾选择模型，密钥保存在 VS Code 密钥存储中' })
      if (!picked) return
      if (picked.id === 'remove') {
        await this.context.secrets.delete(secret)
        await this.context.workspaceState.update(permission, undefined)
        void this.api.window.showInformationMessage('已清除题意和回顾的模型设置。')
        return
      }
      let profile: Profile
      const id = randomUUID()
      if (picked.id === 'api') {
        const raw = await this.api.window.showInputBox({
          title: '模型 API · 服务地址', prompt: '输入 HTTPS 基础地址或完整的 Chat Completions 地址。本机服务支持 HTTP。',
          value: old?.type === 'api' ? old.url : undefined, placeHolder: 'https://api.example.com/v1',
          validateInput: v => endpoint(v) ? undefined : '需要 HTTPS 地址或本机 HTTP 地址。请勿在地址中填写密钥或查询参数。', ignoreFocusOut: true
        })
        if (!raw) return
        const url = endpoint(raw)!
        const model = await this.api.window.showInputBox({
          title: '模型 API · 模型名称', prompt: '按服务商提供的模型 ID 填写。',
          value: old?.type === 'api' && url === old.url ? old.model : undefined, validateInput: v => v.trim() && v.length <= 160 ? undefined : '请输入模型 ID。', ignoreFocusOut: true
        })
        if (!model) return
        const key = await this.api.window.showInputBox({
          title: '模型 API · 密钥', password: true, ignoreFocusOut: true,
          prompt: '发送至 ' + new URL(url).host + '。无需鉴权的服务可留空。'
        })
        if (key === undefined) return
        profile = { id, type: 'api', url, model: model.trim(), key: key.trim() }
      } else {
        const model = await this.choose('选择用于中文题意和开发回顾的模型')
        if (!model) return
        profile = { id, type: 'vscode', model: model.id }
      }
      const mode = await this.api.window.showQuickPick([
        { label: '在本工作区按需调用', detail: '主动打开陌生题目或开发记录时，发送题面与接口示例或项目摘要。日常编辑和重开提醒不联网。', auto: true },
        { label: '仅在点击 AI 按钮时调用', detail: '题意和开发记录先展示本地分析。', auto: false }
      ], { placeHolder: '模型配置保存在本机。其他工作区始终需要主动点击。' })
      if (!mode) return
      await this.context.secrets.store(secret, JSON.stringify(profile))
      await this.context.workspaceState.update(permission, mode.auto ? id : undefined)
      void this.api.window.showInformationMessage('模型已保存。' + (mode.auto ? '本工作区已启用按需调用。' : '仅在主动点击时调用。'))
    } catch (err) {
      void this.api.window.showWarningMessage(err instanceof ModelError ? err.message : '无法保存模型设置，请检查 VS Code 密钥存储。')
    }
  }

  async run(prompt: string, task: 'exercise' | 'journal', auto: boolean, token: vscode.CancellationToken): Promise<string | undefined> {
    if (!this.api.workspace.isTrusted || token.isCancellationRequested) return
    if (auto && !this.context.workspaceState.get(permission)) return
    const profile = await this.profile()
    if (auto && (!profile || profile.id !== this.context.workspaceState.get(permission))) return
    if (token.isCancellationRequested) return
    if (profile?.type === 'api') {
      const abort = new AbortController()
      const cancel = token.onCancellationRequested(() => abort.abort())
      const timer = setTimeout(() => abort.abort(), 45000)
      try {
        return await completion(profile, prompt, abort.signal, this.send)
      } catch (err) {
        if (abort.signal.aborted && !token.isCancellationRequested) throw new ModelError('模型响应超时，请稍后重试。')
        throw err
      } finally { cancel.dispose(); clearTimeout(timer) }
    }
    const message = task === 'exercise' ? '选择模型并发送题面、签名、文档和示例，不发送函数实现。' : '选择模型并发送项目摘要、问题、符号名称和进度，不发送源码文件或测试内容。'
    const model = profile ? (await this.api.lm.selectChatModels({ id: profile.model }))[0] : await this.choose(message, token)
    if (!model && profile) throw new ModelError('所选模型已不可用，请重新配置模型 API。')
    if (!model || token.isCancellationRequested || !this.api.workspace.isTrusted) return
    const response = await model.sendRequest([this.api.LanguageModelChatMessage.User(prompt)],
      { justification: task === 'exercise' ? '用中文解释当前编程题。' : '整理开发进度和下一步建议。' }, token)
    let text = ''
    for await (const chunk of response.text) {
      if (token.isCancellationRequested) return
      text += chunk
      if (text.length >= 4000) break
    }
    if (!text.trim()) throw new ModelError('模型没有返回内容。')
    return text.trim().slice(0, 4000)
  }
}
