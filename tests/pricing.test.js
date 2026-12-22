'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { loadPrices, priceEntry } = require('../plugins/aether-codex/core/lib/prices')
const { pairs } = require('../plugins/aether-codex/core/config/pairs.json')

test('Claude Code uses 5.6 for current aliases and still prices historical calls, including cache', () => {
  const prices = loadPrices()
  const charge = model => priceEntry({ model, input: 1000, output: 100, cacheRead: 2000, cacheWrite: 1000, agent: 'lane' }, prices)
  for (const [alias, usd] of [['sonnet', 0.0057], ['opus', 0.0114]]) {
    const active = pairs.filter(p => p.harness === 'claude' && p.model === alias)
    assert.ok(active.length > 0)
    for (const p of active) assert.equal(p.family, 'claude-' + alias + '-5-6')
    for (const release of ['5-6', '5-5']) assert.equal(charge('claude-' + alias + '-' + release), usd)
  }
  assert.equal(charge('unpriced-fixture'), null)
})
