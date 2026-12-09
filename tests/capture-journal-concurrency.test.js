import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { CAPTURE_DIR, TASKS_FILE, TURNS_FILE, compactCaptureLedgers, deniedSourceIds, readCaptureTaskJournal,
  readCaptureTasks, updateCaptureTask, writeCaptureTask } from '../host/capture-journal.js'

const journalUrl = new URL('../host/capture-journal.js', import.meta.url).href
const id = n => 'cap_' + String(n).padStart(24, '0')
const task = n => ({ id: id(n), status: 'pending', callState: 'not-sent' })

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'capture-journal-writers-'))
  mkdirSync(join(root, CAPTURE_DIR))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('property: a competing process keeps its acknowledged append when the first process rolls back', async t => {
  const root = fixture(t)
  writeCaptureTask(root, task(1))
  const run = (code, value) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs'
      import { join } from 'node:path'
      import { syncBuiltinESMExports } from 'node:module'
      import { writeCaptureTask } from ${JSON.stringify(journalUrl)}
      const [root, encoded] = process.argv.slice(1)
      const task = JSON.parse(encoded)
      const flag = name => join(root, name)
      ${code}
    `, root, JSON.stringify(value)], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    const finished = new Promise(resolve => child.once('close', code => resolve({ code, stderr })))
    return { child, finished }
  }
  async function waitFor(predicate, description) {
    const deadline = Date.now() + 5500
    while (!predicate()) {
      assert.ok(Date.now() < deadline, description)
      await pause(12)
    }
  }
  const first = run(`
    const write = fs.writeSync
    fs.writeSync = (fd, data, ...args) => {
      if (Buffer.isBuffer(data) && data.toString().includes(task.id)) {
        fs.writeFileSync(flag('first-in-append'), '')
        const wait = new Int32Array(new SharedArrayBuffer(4))
        const until = Date.now() + 9000
        while (!fs.existsSync(flag('release-first')) && Date.now() < until) Atomics.wait(wait, 0, 0, 10)
        write(fd, data, 0, 12)
        throw Object.assign(new Error('simulated append failure'), { code: 'EIO' })
      }
      return write(fd, data, ...args)
    }
    syncBuiltinESMExports()
    try { writeCaptureTask(root, task); process.exitCode = 2 }
    catch (error) { if (error.code !== 'EIO') throw error }
  `, task(2))
  let second
  try {
    await waitFor(() => existsSync(join(root, 'first-in-append')), 'first writer never reached append')
    second = run(`
      const open = fs.openSync
      fs.openSync = (path, flags, ...rest) => {
        try { return open(path, flags, ...rest) }
        catch (error) {
          if (flags === 'wx' && String(path).endsWith('.lock') && error.code === 'EEXIST') {
            fs.writeFileSync(flag('second-blocked'), '')
          }
          throw error
        }
      }
      syncBuiltinESMExports()
      writeCaptureTask(root, task)
      fs.writeFileSync(flag('second-committed'), '')
    `, task(3))
    await waitFor(() => ['second-blocked', 'second-committed'].some(name => existsSync(join(root, name))),
      'second writer never reached the ledger')
    writeFileSync(join(root, 'release-first'), '')
    for (const writer of [first, second]) {
      const exit = await writer.finished
      assert.equal(exit.code, 0, exit.stderr)
    }
    assert.deepEqual(readCaptureTasks(root).map(row => row.id), [id(1), id(3)])
    assert.equal(readCaptureTaskJournal(root).corrupt, 0)
  } finally {
    writeFileSync(join(root, 'release-first'), '')
    await Promise.all([first.finished, second?.finished])
  }
})

test('property: a missing final newline cannot swallow the next durable append', t => {
  const root = fixture(t)
  const file = join(root, CAPTURE_DIR, TASKS_FILE)
  for (const tail of [JSON.stringify(task(1)), '{"id":']) {
    writeFileSync(file, tail)
    writeCaptureTask(root, task(3))
    const { rows, corrupt } = readCaptureTaskJournal(root)
    assert.deepEqual(rows.map(row => row.id), tail === '{"id":' ? [id(3)] : [id(1), id(3)])
    assert.equal(corrupt, tail === '{"id":' ? 1 : 0)
  }
})

test('property: each pending revision can be claimed by only one of two competing processes', async t => {
  const root = fixture(t)
  const pending = Array.from({ length: 8 }, (_, index) => writeCaptureTask(root, task(index + 10)))
  const worker = `
    import { updateCaptureTask } from ${JSON.stringify(journalUrl)}
    const [root, worker, encoded] = process.argv.slice(1)
    const claims = JSON.parse(encoded).map(({ id, revision }) => Boolean(updateCaptureTask(root, id, {
      status: 'running', callState: 'requested', worker,
    }, { expectedRevision: revision })))
    console.log(JSON.stringify(claims))
  `
  const run = promisify(execFile)
  const participants = await Promise.all(['a', 'b'].map(name => run(process.execPath,
    ['--input-type=module', '-e', worker, root, name, JSON.stringify(pending)])))
  const [first, second] = participants.map(result => JSON.parse(result.stdout))
  for (let index = 0; index < pending.length; index++) assert.notEqual(first[index], second[index])
  assert.ok(readCaptureTasks(root).every(row => row.callState === 'requested' && row.revision === 2))
})

test('property: compaction cannot discard an unreadable consent row', t => {
  const root = fixture(t)
  const file = join(root, CAPTURE_DIR, TURNS_FILE)
  const turn = { id: 'turn_' + '9'.repeat(24), status: 'done', metadata: 'a'.repeat(270000) }
  const content = `${JSON.stringify(turn)}\n{"id":"unreadable\n${JSON.stringify({ ...turn, revision: 2 })}\n`
  writeFileSync(file, content)
  assert.throws(() => deniedSourceIds(root), /禁存记录/u)
  compactCaptureLedgers(root)
  assert.equal(readFileSync(file, 'utf8'), content)
  assert.throws(() => deniedSourceIds(root), /禁存记录/u)
})

test('property: warm journal updates read only the requested revision and notice replacement by another writer', async t => {
  const root = fixture(t)
  const file = join(root, CAPTURE_DIR, TASKS_FILE)
  const encoded = Array.from({ length: 12 }, (_, i) => JSON.stringify({ ...task(i), revision: 1,
    detail: `这是一条带字节边界的记录 ${i} 👋🏽` })).join('\r\n')
  writeFileSync(file, encoded)
  const read = fs.readFileSync
  let fullReads = 0
  fs.readFileSync = (path, ...args) => {
    if (path === file) fullReads++
    return read(path, ...args)
  }
  syncBuiltinESMExports()
  try {
    for (const index of [2, 11, 0, 8, 4]) {
      const row = updateCaptureTask(root, id(index), { status: 'done' }, { expectedRevision: 1 })
      assert.equal(row.revision, 2)
      assert.ok(row.detail.includes(`${index} 👋🏽`))
    }
    assert.equal(fullReads, 1, 'one full read builds the index, distinct updates use only their own rows')
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
      import { updateCaptureTask, compactCaptureLedgers } from ${JSON.stringify(journalUrl)}
      const [root,id] = process.argv.slice(1)
      updateCaptureTask(root, id, { competitor: 'peer' }, { expectedRevision: 1 })
      compactCaptureLedgers(root)
    `, root, id(9)])
    assert.equal(updateCaptureTask(root, id(9), { wrong: true }, { expectedRevision: 1 }), null)
    const next = updateCaptureTask(root, id(9), { status: 'done' }, { expectedRevision: 2 })
    assert.equal(next.competitor, 'peer')
    assert.equal(next.revision, 3)
    assert.equal(fullReads, 2, 'a foreign commit invalidates the index exactly once')
    const originalBytes = read(file, 'utf8')
    const replacement = file + '.replacement'
    const newBytes = originalBytes.replaceAll('"competitor":"peer"', '"competitor":"newr"')
    assert.equal(Buffer.byteLength(originalBytes), Buffer.byteLength(newBytes))
    writeFileSync(replacement, newBytes)
    renameSync(replacement, file)
    const replaced = updateCaptureTask(root, id(9), { checked: true }, { expectedRevision: 3 })
    assert.equal(replaced.competitor, 'newr')
    assert.equal(fullReads, 3, 'a same-size replacement invalidates offsets from the old inode')
  } finally {
    fs.readFileSync = read
    syncBuiltinESMExports()
  }
  assert.equal(readCaptureTaskJournal(root).corrupt, 0)
  assert.equal(readCaptureTasks(root).find(row => row.id === id(9)).wrong, undefined)
})
