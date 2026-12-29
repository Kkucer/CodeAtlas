import { chromium } from 'playwright-core'
import { mkdirSync, readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { parse } from '../src/parse'
import { exercise } from '../src/context/exercise'
import { emptyNotes, snapshot } from '../src/context/record'
import { readme } from '../src/context/readme'
import { capture } from '../src/context/location'
import { Project } from '../src/project'

const file = parse({ uri: 'stack.py', path: 'stack.py', root: 'test', text: readFileSync('examples/exercise/stack.py', 'utf8') })
const project = new Project([file])
const task = exercise(file)!
const notes = emptyNotes()
const time = new Date('2026-12-10T10:35:00+08:00').getTime()
const pop = capture(project, file.uri, 22, 9)!
const init = capture(project, file.uri, 14, 12)!
const data = snapshot(project, {
  time, notes, readmes: [readme(readFileSync('examples/exercise/README.md', 'utf8'))],
  scan: '', edits: [{ at: pop, time }, { at: init, time: time - 280000 }], resume: pop, tests: [], diagnostics: []
})
const journal = JSON.parse(JSON.stringify(data, (k, v) => v && (k === 'at' || k === 'resume') ? { path: v.path, line: v.line, name: v.name, index: v.line } : v))

async function test() {
  mkdirSync('.test-output', { recursive: true })
  const errors: string[] = []
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 940 }, timezoneId: 'Asia/Shanghai' })
    page.setDefaultTimeout(3000)
    page.on('pageerror', error => errors.push(error.message))
    await page.setContent('<main id="app"></main><script>const posts=[]; function acquireVsCodeApi(){return {postMessage:m=>posts.push(m)}}</script>')
    await page.addStyleTag({ path: 'media/context/view.css' })
    await page.addScriptTag({ path: 'media/context/view.js' })
    const send = (content: object) => page.evaluate(m => window.postMessage(m, '*'), content)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const shot = async (name: string) => {
      await page.mouse.move(2, 1)
      await page.evaluate(() => window.scrollTo(0, 0))
      await page.screenshot({ path: '.test-output/' + name + '.png' })
    }
    const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    assert.deepEqual(await page.evaluate('posts'), [{ type: 'ready' }])
    await send({ type: 'exercise', ticket: 1, data: task, trusted: true })
    await page.locator('h1').waitFor()
    assert.match(await page.locator('h1').innerText(), /实现栈/)
    assert.equal(await page.locator('.state.stub').count(), 1)
    await shot('exercise')
    await button('跳转到 History.pop').click()
    assert.deepEqual(await page.evaluate('posts.at(-1)'), { type: 'part', ticket: 1, index: 2 })
    await page.getByText('示例与预期', { exact: true }).click()
    await page.locator('.example').first().click()
    assert.deepEqual(await page.evaluate('posts.at(-1)'), { type: 'example', ticket: 1, index: 0 })
    await button('AI 解释').click()
    assert.equal(await page.evaluate('posts.at(-1).type'), 'ai')
    await send({ type: 'ai', ticket: 1, busy: true })
    await button('停止模型请求').click()
    assert.equal(await page.evaluate('posts.at(-1).type'), 'stop')
    await send({ type: 'ai', ticket: 1, text: '在给定的接口中维护栈。<img src=x onerror="alert(1)"> ' })
    await page.locator('.ai-text').waitFor()
    assert.equal(await page.locator('img').count(), 0)
    await send({ type: 'exercise', ticket: 2, data: { ...task, needsAI: true }, trusted: false })
    await page.getByText(/受信任|本地只识别/).waitFor()
    assert.equal(await button('AI 解释').count(), 0)
    await send({ type: 'ai', ticket: 1, text: 'outdated' })
    assert.equal(await page.locator('.ai-text').count(), 0)
    await page.setViewportSize({ width: 251, height: 760 })
    await fits()
    await page.getByText('原题与接口说明', { exact: true }).click()
    await fits()
    await shot('exercise-narrow')
    await page.setViewportSize({ width: 640, height: 960 })
    await page.addStyleTag({ content: ':root{color-scheme:light;--vscode-editor-background:#fff;--vscode-editor-foreground:#333;--vscode-descriptionForeground:#616161;--vscode-panel-border:#dedede;--vscode-textLink-foreground:#005fb8;--vscode-button-secondaryBackground:#e7e7e7;--vscode-button-secondaryForeground:#323232;--vscode-button-background:#0067b8;--vscode-editorWarning-foreground:#875600}' })
    const payload = { type: 'journal', ticket: 3, notes, history: [journal], current: journal, trusted: true }
    await send(payload)
    await button('回到上次位置').waitFor()
    await shot('journal')
    await button('回到上次位置').click()
    assert.deepEqual(await page.evaluate('posts.at(-1)'), { type: 'jump', index: 22, ticket: 3 })
    await page.getByText('重要变量和数据结构', { exact: true }).click()
    await page.getByText('History.pages', { exact: true }).waitFor()
    await page.getByText('程序架构', { exact: true }).click()
    await page.getByText(/已分析 1 个 Python 文件/).waitFor()
    await button('补充项目记录').click()
    await page.getByLabel('目标', { exact: true }).fill('增加访问历史的上限')
    await send({ ...payload, ticket: 4 })
    await page.waitForFunction('message.ticket===4')
    assert.equal(await page.getByLabel('目标', { exact: true }).inputValue(), '增加访问历史的上限')
    await page.getByText('保存补充').click()
    assert.deepEqual(await page.evaluate('posts.at(-1)'), { type: 'save', ticket: 4, notes: { ...notes, goal: '增加访问历史的上限' } })
    await send({ ...payload, ticket: 5 })
    await page.getByLabel('选择开发记录').selectOption('1')
    assert.equal(await button('AI 梳理').count(), 0)
    assert.equal(await button('补充项目记录').count(), 0)
    await page.setViewportSize({ width: 238, height: 820 })
    await fits()
    await page.getByLabel('选择开发记录').selectOption('0')
    await fits()
    await button('AI 梳理').click()
    await send({ type: 'ai', ticket: 5, notice: '服务不可用' })
    await page.getByText('服务不可用').waitFor()
    await fits()
    await shot('journal-narrow')
    await send({ type: 'journal', ticket: 6, disabled: true, folder: true })
    await page.getByText(/已暂停记录/).waitFor()
    assert.equal(await page.locator('.section').count(), 0)
    assert.deepEqual(errors, [])
    console.log('Chinese brief, opt-in AI, editable journal, previous session, safe rendering and themes passed')
  } catch (e) { console.error(errors); throw e } finally { await browser.close() }
}
test().catch(e => { console.error(e); process.exitCode = 1 })
