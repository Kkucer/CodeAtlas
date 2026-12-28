import { chromium, type Page } from 'playwright-core'
import { readFileSync, mkdirSync } from 'node:fs'
import assert from 'node:assert/strict'
import { parse } from '../src/parse'
import { Project } from '../src/project'
import { ComplexitySession } from '../src/complexity/session'

const source = readFileSync('examples/complexity/algorithms.py', 'utf8')
const load = (text = source) => new Project([parse({ text, uri: 'demo', path: 'algorithms.py', root: 'examples' })])
const action = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
async function shot(page: Page, name: string) {
  await page.mouse.move(1, 1)
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: '.test-output/' + name + '.png' })
  const width = await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth])
  assert.equal(width[0], width[1], name + ' should not scroll horizontally')
}

async function test() {
  mkdirSync('.test-output', { recursive: true })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  const errors: string[] = []
  try {
    const page = await browser.newPage({ viewport: { width: 648, height: 370 }, deviceScaleFactor: 1 })
    page.setDefaultTimeout(4500)
    page.on('pageerror', e => errors.push(e.message))
    await page.setContent('<body class="vscode-dark"><main id="analysis"></main><script>' +
      'const messages=[];function acquireVsCodeApi(){return {postMessage: msg=>messages.push(msg)}}</script></body>')
    await page.addStyleTag({ path: 'media/complexity/panel.css' })
    await page.addScriptTag({ path: 'media/complexity/panel.js' })
    assert.deepEqual(await page.evaluate('messages'), [{ type: 'ready' }])
    const session = new ComplexitySession()
    let project = load()
    const send = async (message: object) => page.evaluate(msg => window.postMessage(msg, '*'), message)
    const update = async (name: string, pinned = false) => {
      const message = session.open(project, 'demo/' + name)
      assert.ok(!Object.hasOwn(message, 'explanation'))
      await send({ ...message, pinned })
      await page.getByText(name + '()', { exact: true }).waitFor()
      return message.ticket
    }
    const answer = async (metric: 'time' | 'space') => {
      const msg = await page.evaluate('messages.at(-1)') as { type: string; ticket: number; request: number; metric: 'time' | 'space' }
      assert.equal(msg.type, 'explain')
      assert.equal(msg.metric, metric)
      const detail = session.explain(project, msg.ticket, msg.request, msg.metric)!
      await send(detail)
      await page.locator('.step').first().waitFor()
      return detail
    }
    const initial = await update('sorted_squares')
    assert.equal(await page.locator('.step').count(), 0)
    assert.equal(await page.locator('#derivation').innerHTML(), '')
    assert.equal(await page.locator('#derivation').isHidden(), true)
    assert.equal(await page.evaluate('messages.length'), 1)
    assert.equal(await page.locator('.time .order').innerText(), 'O(n log n)')
    assert.equal(await page.locator('.space .order').innerText(), 'O(n)')
    assert.doesNotMatch(await page.locator('body').innerText(), /排序| × |比较|推导|工作量/)
    await shot(page, 'complexity')
    await action(page, '跳转到函数定义').click()
    assert.deepEqual(await page.evaluate('messages.at(-1)'), { type: 'definition', ticket: initial })
    await action(page, '固定当前函数').click()
    assert.deepEqual(await page.evaluate('messages.at(-1)'), { type: 'pin' })
    await send({ type: 'pinned', pinned: true })
    await action(page, '取消固定，跟随编辑器').waitFor()
    await action(page, '切换函数').click()
    assert.deepEqual(await page.evaluate('messages.at(-1)'), { type: 'choose' })
    assert.equal(await page.evaluate('messages.filter(m=>m.type==="explain").length'), 0)
    await page.setViewportSize({ width: 648, height: 825 })
    await action(page, '解释时间').click()
    const time = await answer('time')
    assert.equal(await page.locator('.step').count(), 3)
    assert.equal(await page.locator('.detail-title').innerText(), '时间复杂度怎么算')
    await shot(page, 'complexity-time')
    await page.locator('.source').nth(1).click()
    const jump = await page.evaluate('messages.at(-1)') as { ticket: number; request: number; index: number }
    const loc = session.location(project, jump.ticket, jump.request, jump.index)!
    assert.equal(source.slice(loc.from, loc.to), 'sorted(squares)')
    await action(page, '解释空间').click()
    const space = await answer('space')
    assert.equal(await page.locator('.detail-title').innerText(), '空间复杂度怎么算')
    assert.doesNotMatch(await page.locator('.detail').innerText(), /合并顺序执行/)
    await send(time)
    assert.equal(await page.locator('.detail-title').innerText(), '空间复杂度怎么算')
    await action(page, '收起空间').click()
    assert.equal(await page.locator('#derivation').innerHTML(), '')
    await send(space)
    assert.equal(await page.locator('#derivation').isHidden(), true)
    await action(page, '解释时间').click()
    await answer('time')
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#derivation').isHidden(), true)
    assert.equal(await action(page, '解释时间').evaluate(e => e === document.activeElement), true)
    await page.addStyleTag({
      content: ':root {--vscode-editor-background:#fff;--vscode-editor-foreground:#313131;' +
        '--vscode-descriptionForeground:#565656;--vscode-focusBorder:#0078d4;--vscode-textLink-foreground:#005fb8;' +
        '--vscode-symbolIcon-functionForeground:#653398;--vscode-symbolIcon-variableForeground:#14599b}'
    })
    await page.evaluate(() => document.body.className = 'vscode-light')
    await page.setViewportSize({ width: 492, height: 730 })
    await update('collect_matches')
    await action(page, '解释空间').click()
    await answer('space')
    await shot(page, 'complexity-space')
    await update('count_matches')
    assert.equal(await page.locator('.step').count(), 0)
    assert.equal(await page.locator('.space .order').innerText(), 'O(1)')
    await page.setViewportSize({ width: 220, height: 850 })
    await action(page, '解释时间').click()
    await answer('time')
    await shot(page, 'complexity-narrow')
    project = load('def count_matches(rows): return 7')
    const refresh = session.open(project, 'demo/count_matches')
    await send(refresh)
    await page.locator('.time .order').getByText('O(1)', { exact: true }).or(page.locator('.time .order').filter({ hasText: 'O(1)' })).first().waitFor()
    assert.equal(await page.locator('.step').count(), 0)
    await send(time)
    assert.equal(await page.locator('.step').count(), 0)
    project = load('def custom(items): return third_party.run(items, "<img src=bad>")')
    await update('custom')
    assert.equal(await page.locator('.uncertain').count(), 2)
    assert.equal(await page.locator('.detail').isHidden(), true)
    await action(page, '解释时间').click()
    await answer('time')
    assert.equal(await page.locator('img').count(), 0)
    assert.match(await page.locator('.reason').innerText(), /third_party.run/)
    await send(session.open(project))
    await page.getByText(/不可用/).waitFor()
    await action(page, '切换函数').waitFor()
    assert.deepEqual(errors, [])
    console.log('Complexity panel summaries, explicit explanations, stale responses, editing, themes and narrow layout passed')
  } finally { await browser.close() }
}
test().catch(e => { console.error(e); process.exitCode = 1 })
