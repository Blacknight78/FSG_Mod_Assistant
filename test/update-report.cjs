/* global __dirname, console, process */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const source = fs.readFileSync(path.join(__dirname, '../modAssist_main.js'), 'utf8')
const start = source.indexOf("ipcMain.handle('update:downloadApplySelected'")
const end = source.indexOf("ipcMain.on('dispatch:resolve'", start)
let handler
let calls = 0
let refreshed = 0
const progress = []
vm.runInNewContext(source.slice(start, end), {
  ipcMain: { handle(_name, fn) { handler = fn } },
  app: { getPath: () => 'test-only' }, path,
  serveIPC: { log: { warning() {} } },
  fsPromise: { mkdir: async () => {} },
  downloadToVaultAndApplyUpdate: async (_download, onStage) => {
    onStage('vault')
    if (++calls === 2) throw new Error('Download rejected')
    onStage('backup')
    onStage('install')
    return {}
  },
  addCollectionHistoryEntry() {}, updateSourceTypeLabel: value => value,
  refreshCollectionAfterUpdate: async () => { refreshed++ },
})
const event = { sender: { isDestroyed: () => false, send(name, payload) { progress.push({ name, ...payload }) } } }
handler(event, ['First', 'Second', 'Third'].map(modName => ({modName}))).then(result => {
  assert.equal(result.count, 1)
  assert.equal(result.results[0].ok, true)
  assert.equal(result.results[1].error, 'Download rejected')
  assert.equal(result.results[2].skipped, true)
  assert.equal(calls, 2)
  assert.equal(refreshed, 1)
  assert.ok(progress.every(entry => entry.name === 'update:applyProgress' && entry.total === 3))
  assert.equal(progress.map(entry => `${entry.completed}:${entry.modName}:${entry.stage}`).join(','),
    '0:First:prepare,0:First:vault,0:First:backup,0:First:install,1:Second:prepare,1:Second:vault,1::refresh')
  console.log('PASS: collection progress, partial success, failure and unattempted results')
}).catch(error => { console.error(error); process.exitCode = 1 })
