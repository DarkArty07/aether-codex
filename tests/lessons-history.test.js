'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { causeKey } = require('../plugins/aether-codex/core/lib/lessons-cases.js')
const lessons = require('../plugins/aether-codex/core/lib/lessons.js')
const { recordDelivery, readDeliveries } = require('../plugins/aether-codex/core/lib/lessons-delivery.js')

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lessons-history-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a moved line or reordered scope preserves the lesson, HTTP codes and ports stay distinct', () => {
  const id = (rule, scope = ['src/**', 'test/**']) => causeKey({ rule, scope })
  assert.equal(id('Read src/file.js:7'), id('Read src/file.js:15:4', ['test/**', './src/**']))
  assert.notEqual(id('Check status:401'), id('Check status:403'))
  assert.notEqual(id('Listen localhost:8080'), id('Listen localhost:8081'))
})

test('a damaged ledger stays readable and cannot lose rows on write', t => {
  const repo = fixture(t)
  lessons.recordLesson(repo, { scope: ['src/**'], rule: 'Handle empty headers' })
  const file = lessons.lessonsPath(repo)
  fs.appendFileSync(file, '{"id":')
  const before = fs.readFileSync(file)
  assert.equal(lessons.readLessons(repo).length, 1)
  assert.throws(() => lessons.recordLesson(repo, { rule: 'New row' }), /lessons.jsonl.*2/)
  assert.deepEqual(fs.readFileSync(file), before)
})

test('a repeated delivery counts once for the same swarm unit', t => {
  const repo = fixture(t)
  const entry = { job: 'run:example', task: 'task-1', lesson: 'les-a0000000', state: 'delivered', via: 'swarm' }
  const send = task => recordDelivery(repo, [{ ...entry, task }], { unique: true })
  send('task-1')
  send('task-1')
  send('task-2')
  assert.deepEqual(readDeliveries(repo).map(row => row.task), ['task-1', 'task-2'])
})
