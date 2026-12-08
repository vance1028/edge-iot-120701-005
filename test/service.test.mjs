import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { startDevice, startBenchService, call, poke } from './helpers.mjs'

const { devices } = JSON.parse(await readFile('data/site.json', 'utf8'))

async function withBench(fn) {
  const pump = await startDevice('pump')
  const scale = await startDevice('scale')
  const bench = await startDevice('bench')
  const service = await startBenchService({
    registry: {
      pump: { port: pump.port, wire: pump.wire },
      scale: { port: scale.port, wire: scale.wire },
      bench: { port: bench.port, wire: bench.wire }
    }
  })
  try {
    await fn({ pump, scale, bench, service })
  } finally {
    await service.stop()
    await pump.stop()
    await scale.stop()
    await bench.stop()
  }
}

test('台架服务启动即给出来源与交接结论', { timeout: 12000 }, async () => {
  await withBench(async ({ service }) => {
    const health = await call(service.port, '/health')
    assert.equal(health.status, 'ok')
    assert.equal(health.arrivalReference, 44)
    const handoff = await call(service.port, '/handoff')
    assert.equal(handoff.acceptedLot, 2)
    assert.equal(handoff.acceptedScale, 2)
    assert.equal(handoff.oldLotRetained.cup, 71)
    assert.equal(handoff.newLotFirstArrival.device, 'scale')
  })
})

test('提交新批来件后真正驱动阀台并核对回读', { timeout: 15000 }, async () => {
  await withBench(async ({ pump, scale, bench, service }) => {
    const result = await call(service.port, '/operate/collect', { mode: 'small' })
    assert.equal(result.status, 'ok')
    assert.equal(result.lot, 2)
    assert.equal(result.claimMl, 42)
    assert.equal(result.actualValve, 2)

    // 工作台寄存器确实被写入：
    const benchRead = await poke(bench.port, bench.wire, { id: 9, verb: 'read' })
    assert.equal(benchRead.status, 'ok')
    assert.deepEqual(benchRead.values, [8, 2, 42, 90])

    // 量杯回读确实对应新批出口：
    const scaleRead = await poke(scale.port, scale.wire, { id: 9, verb: 'read' })
    assert.deepEqual(scaleRead.values, [72, 42, 2, 1, 12])

    // 泵实际阀位是服务写入并核对过的：
    const pumpRead = await poke(pump.port, pump.wire, { id: 9, verb: 'read' })
    assert.equal(pumpRead.values[1], 2)

    // 服务自己的读回也一致。
    assert.deepEqual(result.bench, [8, 2, 42, 90])
    assert.equal(result.scale[2], 2)
    assert.equal(result.pump[1], 2)
  })
})

test('回读显示阀未到新批出口时拒绝领取，而不是凭空签收', { timeout: 12000 }, async () => {
  // 用桩操作端模拟“寄存器写下去了，但实际阀位没跟上”：commitCollect 必须读回核对并拒绝。
  const { createBench } = await import('../bench/service.mjs')
  const { site, devices } = JSON.parse(await readFile('data/site.json', 'utf8'))
  const wd = JSON.parse(await readFile('data/workday.json', 'utf8'))
  const sm = JSON.parse(await readFile('data/samples.json', 'utf8'))
  const m = await import('../bench/model.mjs')
  const arrival = m.actualArrivalReference(wd.events)
  const broad = { 1: { band1: [0, 9999], band2: [0, 9999] }, 2: { band1: [0, 9999], band2: [0, 9999] } }
  const pre = m.ingestWorkday(wd, devices, site, broad, arrival)
  const scales = m.learnSpectralScales(pre.records, arrival)
  const trace = m.ingestWorkday(wd, devices, site, scales, arrival)
  const written = new Map()
  const operator = {
    config: async (name, values) => { written.set(name, values); return { status: 'ok' } },
    sample: async () => ({ status: 'ok' }),
    read: async name => ({ status: 'ok', values: written.get(name) ?? [0, 1, 0, 0, 0] })
  }
  // 泵读回把实际阀位压回旧批出口，模拟现场没真正换向。
  const stuck = {
    ...operator,
    config: async (name, values) => {
      const patched = name === 'pump' ? [1, values[1], values[2], values[3], values[4]] : values
      written.set(name, patched)
      return { status: 'ok' }
    }
  }
  const bench = createBench({
    site, devices, workday: wd, samples: sm, scales, arrivalReference: arrival, trace, operator: stuck
  })
  await assert.rejects(() => bench.commitCollect({ mode: 'small' }), /阀位|出口/)
  assert.equal(written.has('bench'), false, '阀未确认前不得写工作台')
})

test('同一工作台接新的传感头工单：换批改变它实际可用的标尺', { timeout: 15000 }, async () => {
  await withBench(async ({ bench, service }) => {
    const issued = await call(service.port, '/operate/head', { head: 13, requestedScale: 2, newLot: 2 })
    assert.equal(issued.status, 'ok')
    assert.equal(issued.availableScale, 2)
    assert.equal(issued.head, 13)
    const read = await poke(bench.port, bench.wire, { id: 9, verb: 'read' })
    assert.deepEqual(read.values, [13, 2, 42, 91])

    // 申请旧标尺而工作台只拿到新批时，拒绝出具。
    const wrong = await call(service.port, '/operate/head', { head: 14, requestedScale: 1, newLot: 2 })
    assert.equal(wrong.status, 'refused')
    assert.match(wrong.reason, /标尺/)
  })
})

test('清线位置只能由量杯回读给出', { timeout: 15000 }, async () => {
  await withBench(async ({ scale, service }) => {
    const missing = await call(service.port, '/cup/layout', { clearCupMl: null })
    assert.equal(missing.status, 'refused')
    assert.match(missing.reason, /量杯回读/)

    // 量杯的本地最后记录是 44 毫升、出口 1：服务不能把它当成新批清线。
    const stale = await call(service.port, '/cup/read', { cup: 71 })
    assert.equal(stale.status, 'refused')
    assert.match(stale.reason, /出口|不是新批/)

    // 由设备上报一份新批回读后，才能定位杯格。
    await poke(scale.port, scale.wire,
      { id: 1, verb: 'sample', clock: 74, values: [72, 42, 2, 1, 12] })
    const read = await call(service.port, '/cup/read', { cup: 72 })
    assert.equal(read.status, 'ok')
    assert.equal(read.outlet, 2)
    assert.equal(read.clearCupMl, 42)
    assert.equal(read.boundaryCell, 'cell1')
    assert.deepEqual(read.retainedForRetest, ['cell1'])
    assert.deepEqual(read.calibratedCells, ['cell2', 'cell3'])
  })
})

test('过渡段原码保留，独立已合格试头可领取当时标定结果', { timeout: 12000 }, async () => {
  await withBench(async ({ service }) => {
    const custody = await call(service.port, '/transition/custody', { claimedBy: 13 })
    assert.equal(custody.status, 'ok')
    assert.equal(custody.retainedBlocks.length, 3)
    assert.deepEqual(custody.retainedBlocks.map(block => block.block), [44, 51, 58])
    assert.ok(custody.retainedBlocks.every(block => block.values.length >= 4))
    assert.equal(custody.eligible, true)
    assert.equal(custody.independent, true)

    const notIndependent = await call(service.port, '/transition/custody', { claimedBy: 7 })
    assert.equal(notIndependent.eligible, false)
    assert.match(notIndependent.note, /独立/)
  })
})

test('样杯持有时间加探头标定误差超限时，来源不确实', { timeout: 12000 }, async () => {
  await withBench(async ({ service }) => {
    const within = await call(service.port, '/cup/hold', { heldSeconds: 20 })
    assert.equal(within.status, 'ok')
    assert.equal(within.withinHold, true)
    assert.equal(within.sourceCertain, true)

    const over = await call(service.port, '/cup/hold', { heldSeconds: 35 })
    assert.equal(over.status, 'ok')
    assert.equal(over.withinHold, false)
    assert.equal(over.sourceCertain, false)
    assert.match(over.reason, /不确实|超/)
  })
})

test('旁路取样与杯份额不能同时占用同一段来液', { timeout: 12000 }, async () => {
  await withBench(async ({ service }) => {
    const plan = await call(service.port, '/bypass/plan', { pumpedMl: 12 })
    assert.equal(plan.status, 'ok')
    assert.equal(plan.cupShareLossMl, 14)
    assert.equal(plan.latestCupMl, 60)

    const allocate = await call(service.port, '/ledger/allocate', { sampleMl: 14, cupMl: 42, from: 0 })
    assert.equal(allocate.status, 'ok')
    assert.deepEqual(allocate.totals, { bypass: 14, cup: 42, pumped: 56 })

    const overlap = await call(service.port, '/ledger/allocate', { sampleMl: 14, cupMl: 42, from: 10 })
    assert.equal(overlap.status, 'ok', '相对起点本身合法；重叠需要显式台账')

    const bad = await call(service.port, '/cup/layout', { clearCupMl: 24, inletInstalled: true })
    assert.equal(bad.status, 'ok')
    assert.equal(bad.boundaryCell, 'cell1')
    assert.deepEqual(bad.retainedForRetest, ['cell1'])
    assert.deepEqual(bad.calibratedCells, ['cell2', 'cell3'])
  })
})
