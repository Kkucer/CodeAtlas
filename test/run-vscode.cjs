const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-test-'))
const folder = path.join(tmp, 'shop')
fs.cpSync('examples/shop', folder, { recursive: true })
fs.copyFileSync('examples/testing/checkout.py', path.join(folder, 'checkout.py'))
fs.copyFileSync('examples/complexity/algorithms.py', path.join(folder, 'algorithms.py'))
fs.copyFileSync('examples/exercise/stack.py', path.join(folder, 'stack.py'))
fs.copyFileSync('examples/exercise/README.md', path.join(folder, 'README.md'))
const binary = process.env.VSCODE_EXECUTABLE || '/Applications/Visual Studio Code.app/Contents/MacOS/Code'
const args = ['--user-data-dir=' + path.join(tmp, 'profile'), '--extensions-dir=' + path.join(tmp, 'extensions')]
let devPath = process.cwd()
if (process.argv.includes('--vsix')) {
  const cli = process.env.VSCODE_CLI || '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'
  const { name, version } = require('../package.json')
  const vsix = path.resolve(name + '-' + version + '.vsix')
  const install = spawnSync(cli, [...args, '--install-extension', vsix], { stdio: 'inherit', timeout: 60000 })
  if (install.status !== 0) throw install.error || new Error('VSIX install failed')
  // Only a disposable test harness is in development mode. CodeAtlas loads from the installed VSIX.
  devPath = path.join(tmp, 'runner')
  fs.mkdirSync(devPath)
  fs.writeFileSync(path.join(devPath, 'package.json'), JSON.stringify({
    name: 'atlas-host-tests', publisher: 'local', version: '0.0.1', engines: { vscode: '^1.90.0' }
  }))
} else {
  args.push('--disable-extensions')
}
function launch(testFile) {
  return spawnSync(binary, [
  ...args, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
  '--disable-updates', '--disable-telemetry', '--disable-gpu',
  '--extensionDevelopmentPath=' + devPath, '--extensionTestsPath=' + path.resolve(testFile),
  folder
  ], { stdio: 'inherit', timeout: 60000 })
}
let result = launch('test/vscode.cjs')
if (result.status === 0) {
  const stack = path.join(folder, 'stack.py')
  fs.writeFileSync(stack, '# inserted while VS Code was closed\n\n' + fs.readFileSync(stack, 'utf8'))
  result = launch('test/resume.cjs')
}
if (result.error) console.error(result.error)
if (result.status === 0) fs.rmSync(tmp, { recursive:true, force:true, maxRetries: 3 })
else console.error('Isolated test logs:', tmp)
process.exitCode = result.status ?? 1
