// Executed by a separate VS Code Extension Host with a disposable workspace.
const vscode = require('vscode')
const assert = require('node:assert/strict')
const path = require('node:path')

exports.run = async function () {
  const { workspace, window, commands, Uri, Range } = vscode
  const root = workspace.workspaceFolders[0].uri
  const open = name => workspace.openTextDocument(Uri.joinPath(root, name))
  const main = await open('main.py')
  const editor = await window.showTextDocument(main)
  const extension = vscode.extensions.getExtension('codeatlas-local.codeatlas-python')
  assert.ok(extension, 'extension registered')
  await extension.activate()
  await commands.executeCommand('codeAtlas.refresh')
  async function info(doc, offset) {
    const hovers = await commands.executeCommand('vscode.executeHoverProvider', doc.uri, doc.positionAt(offset))
    const all = hovers.flatMap(h => h.contents.map(c => c.value)).filter(Boolean)
    return all.find(s => s.includes('command:codeAtlas.jump')) || ''
  }
  const cursor = main.getText().indexOf('checkout')
  editor.selection = new vscode.Selection(main.positionAt(cursor),main.positionAt(cursor))
  const method = await info(main, cursor)
  assert.match(method, /结算指定数量/)
  assert.match(method, /float/)
  assert.match(method, /quantity/)
  assert.match(method, /main\.py:7/)
  assert.match(method, /\[生成测试\]\(command:codeAtlas.testing\?/)
  assert.doesNotMatch(method, /复杂度|推导/)
  const flowLink = method.match(/\[查看工作流程\]\(command:codeAtlas.workflow\?([^)]+)\)/)
  assert.ok(flowLink, 'workflow link')
  const [targetId] = JSON.parse(decodeURIComponent(flowLink[1]))
  assert.match(targetId, /pricing\.py\/Cart\/checkout$/)
  await commands.executeCommand('codeAtlas.overview')
  await commands.executeCommand('codeAtlas.dataFlow')
  await commands.executeCommand('codeAtlas.workflowPanel',main.uri.toString())
  assert.ok(!window.tabGroups.all.flatMap(g=>g.tabs).some(t=>t.label.startsWith('流程 · main.py') || t.label==='工作流程'))
  console.log('CodeAtlas optional views and contextual workflow commands passed')
  await commands.executeCommand('codeAtlas.workflow', targetId)
  await commands.executeCommand('codeAtlas.workflow')
  await commands.executeCommand('codeAtlas.local')
  const link = method.match(/\[pricing\.py:23\]\(command:codeAtlas.jump\?([^)]+)\)/)
  assert.ok(link, 'definition link')
  await commands.executeCommand('codeAtlas.jump', ...JSON.parse(decodeURIComponent(link[1])))
  const target = window.activeTextEditor
  assert.equal(path.basename(target.document.fileName), 'pricing.py')
  assert.equal(target.document.getText(target.selection), 'checkout')
  const param = method.match(/\[quantity\]\(command:codeAtlas.jump\?([^)]+)\)/)
  await commands.executeCommand('codeAtlas.jump', ...JSON.parse(decodeURIComponent(param[1])))
  assert.equal(target.document.getText(target.selection), 'quantity')
  const original = target.document.getText()
  const at = original.indexOf('float:', original.indexOf('def checkout'))
  const range = new Range(target.document.positionAt(at), target.document.positionAt(at + 5))
  assert.ok(await target.edit(edit => edit.replace(range, 'int')))
  assert.ok(target.document.isDirty)
  await new Promise(resolve => setTimeout(resolve, 350))
  const modified = await info(main, cursor)
  assert.match(modified.replaceAll('&nbsp;', ' '), /返回值\*\*　int · 整数/)
  assert.doesNotMatch(modified, /float/)
  await commands.executeCommand('workbench.action.files.revert')
  await commands.executeCommand('codeAtlas.refresh')
  assert.match(await info(main, cursor), /float/)
  const temp = await workspace.openTextDocument({language:'python', content:'名 = "🌏"\n结果 = 名 + "!"\n'})
  assert.match(await info(temp, temp.getText().lastIndexOf('名')), /字符串/)
  assert.equal(await info(main, main.getText().indexOf('收据')), '')
  // The panel title is updated only when its webview has loaded and requested
  // a diagram from the extension. Check navigation between two different files.
  async function checkPanel(id, expected, testing=false) {
    await commands.executeCommand(testing?'codeAtlas.testingPanel':'codeAtlas.workflowPanel', id)
    const tabs = () => window.tabGroups.all.flatMap(group => group.tabs)
    for (let i = 0; i < 100; i++) {
      const tab = tabs().find(tab => tab.label === (testing?'测试 · ':'流程 · ') + expected)
      if (tab) return tab
      await new Promise(resolve => setTimeout(resolve,100))
    }
    assert.fail('Missing panel for ' + expected + '. Tabs: ' + tabs().map(t=>t.label))
  }
  await checkPanel(targetId,'Cart.checkout')
  const orderId = Uri.joinPath(root, 'orders.py').toString() + '/Order'
  const quoteId = orderId + '/quote'
  await checkPanel(quoteId, 'Order.quote')
  await commands.executeCommand('codeAtlas.workflowStep', quoteId, 1)
  const selectedStep = window.activeTextEditor
  assert.equal(path.basename(selectedStep.document.fileName),'orders.py')
  assert.equal(selectedStep.selection.start.line,15)
  assert.equal(selectedStep.document.getText(selectedStep.selection),'raise ValueError("数量必须为正")')
  await commands.executeCommand('codeAtlas.workflowStep', quoteId, 999)
  assert.equal(selectedStep.selection.start.line,15)
  assert.ok(await selectedStep.edit(edit => edit.insert(new vscode.Position(15,0), '            # 未保存的行\n')))
  await new Promise(resolve=>setTimeout(resolve,500))
  await commands.executeCommand('codeAtlas.workflowStep', quoteId, 1)
  assert.equal(selectedStep.selection.start.line,16)
  assert.equal(selectedStep.document.getText(selectedStep.selection),'raise ValueError("数量必须为正")')
  await commands.executeCommand('workbench.action.files.revert')
  const tab = await checkPanel(orderId,'Order')
  await window.tabGroups.close(tab)
  const checkout = await open('checkout.py')
  const qEditor = await window.showTextDocument(checkout)
  const testId = checkout.uri.toString() + '/quote'
  const position = checkout.positionAt(checkout.getText().indexOf('rate ='))
  qEditor.selection = new vscode.Selection(position, position)
  await commands.executeCommand('codeAtlas.testing',testId)
  const tested = await checkPanel(testId, 'quote', true)
  const results = await commands.executeCommand('codeAtlas.runTests',testId)
  assert.ok(results, 'extension returned a test report')
  assert.deepEqual(results.slice(0,3).map(r=>r.status),['pass','fail','pass'])
  assert.deepEqual(results[1].differences[0],{path:'$.payment.total',expected:90,actual:100,reason:'值不同'})
  assert.deepEqual(results[1].changes[1],['rate = 1.0'])
  assert.ok(results.slice(3).every(r=>r.status==='observed'))
  assert.equal(results[2].frames.at(-1).uri, checkout.uri.toString())
  await window.tabGroups.close(tested)
  await window.showTextDocument(checkout)
  assert.ok(await qEditor.edit(edit=>edit.insert(new vscode.Position(0,0),'# unsaved\n')))
  assert.equal(await commands.executeCommand('codeAtlas.runTests',testId),undefined)
  await commands.executeCommand('workbench.action.files.revert')
  await commands.executeCommand('codeAtlas.refresh')
  console.log('CodeAtlas Python test mode passed')
  const algorithms = await open('algorithms.py')
  const algorithmEditor = await window.showTextDocument(algorithms, vscode.ViewColumn.One)
  const selectCode = text => {
    const pos = algorithms.positionAt(algorithms.getText().indexOf(text))
    algorithmEditor.selection = new vscode.Selection(pos, pos)
  }
  const findComplexity = async name => {
    const tabs = () => window.tabGroups.all.flatMap(group => group.tabs)
    for (let i=0;i<90;i++) {
      const tab = tabs().find(t=>t.label==='复杂度 · '+name)
      if (tab) return tab
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    assert.fail('Missing complexity panel for '+name+' in '+tabs().map(t=>t.label))
  }
  const symbolId = name => algorithms.uri.toString()+'/'+name
  selectCode('matches.append')
  const summary = await commands.executeCommand('codeAtlas.complexity')
  assert.equal(summary.id,symbolId('collect_matches'))
  assert.equal(summary.time,'O(n · m)')
  assert.equal(summary.space,'O(n · m)')
  assert.ok(!Object.hasOwn(summary,'explanation'))
  await findComplexity('collect_matches')
  await window.showTextDocument(algorithms,vscode.ViewColumn.One)
  selectCode('middle =')
  await findComplexity('binary_search')
  const sort = await commands.executeCommand('codeAtlas.complexity',symbolId('sorted_squares'))
  assert.equal(sort.time,'O(n log n)')
  await findComplexity('sorted_squares')
  await window.showTextDocument(algorithms,vscode.ViewColumn.One)
  const start = algorithms.getText().indexOf('sorted(squares)')
  const sortRange = new Range(algorithms.positionAt(start),algorithms.positionAt(start+'sorted(squares)'.length))
  assert.ok(await algorithmEditor.edit(edit=>edit.replace(sortRange,'squares')))
  assert.ok(algorithms.isDirty)
  const revised = await commands.executeCommand('codeAtlas.complexity',symbolId('sorted_squares'))
  assert.deepEqual([revised.time,revised.space],['O(n)','O(n)'])
  const flow = await checkPanel(targetId,'Cart.checkout')
  const cost = await findComplexity('sorted_squares')
  assert.notEqual(flow,cost)
  await window.tabGroups.close([flow,cost])
  await window.showTextDocument(algorithms,vscode.ViewColumn.One)
  await commands.executeCommand('workbench.action.files.revert')
  console.log('CodeAtlas on-demand complexity analysis passed')
  const external = Uri.joinPath(root, 'new_module.py')
  const client = 'from new_module import calc\nvalue = calc()\n'
  // Use a real file in this isolated project so imports resolve within its root.
  const consumer = Uri.joinPath(root, 'consumer.py')
  await workspace.fs.writeFile(consumer, Buffer.from(client))
  const doc = await workspace.openTextDocument(consumer)
  const call = doc.getText().lastIndexOf('calc')
  async function waitForHover(pattern) {
    let value
    for (let i = 0; i < 50; i++) {
      value = await info(doc, call)
      if (pattern.test(value)) return
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    assert.match(value, pattern)
  }
  await workspace.fs.writeFile(external, Buffer.from('def calc() -> int: return 2\n'))
  await waitForHover(/返回整数/)
  await workspace.fs.writeFile(external, Buffer.from('def calc() -> bool: return True\n'))
  await waitForHover(/返回布尔值/)
  await workspace.fs.delete(external)
  await waitForHover(/^$/)
  console.log('CodeAtlas Extension Host tests passed')
}
