import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  WRAP,
  mod,
  expectedClock,
  clockDistance,
  clockMatches,
  oldColorLot,
  learnSpectralScales,
  classifySpectrum,
  actualArrivalReference,
  ingestWorkday,
  traceBlocks,
  lineProfile,
  samplePurity,
  earliestSampleStart,
  earliestClearEvidence,
  buildCells,
  evaluateCells,
  assertDisjoint,
  ledgerTotals,
  wholeContainerClose,
  feasibleByDeadline
} from '../bench/model.mjs'

const { site, devices } = JSON.parse(await readFile('data/site.json', 'utf8'))
const workday = JSON.parse(await readFile('data/workday.json', 'utf8'))
const samples = JSON.parse(await readFile('data/samples.json', 'utf8'))

const arrival = actualArrivalReference(workday.events)
const broadScales = { 1: { band1: [0, 9999], band2: [0, 9999] }, 2: { band1: [0, 9999], band2: [0, 9999] } }
const pre = ingestWorkday(workday, devices, site, broadScales, arrival)
const scales = learnSpectralScales(pre.records, arrival)
const trace = ingestWorkday(workday, devices, site, scales, arrival)

test('时钟偏移、回绕与容器误差', () => {
  assert.equal(mod(65531 + 5), 0)
  assert.equal(mod(-1), WRAP - 1)
  assert.equal(expectedClock(7, 65524), 65531)
  assert.equal(clockDistance(65531, 2), 7)
  const old = devices.find(device => device.name === 'old-color')
  assert.ok(clockMatches({ clock: 65531, reference: 7 }, old))
  assert.ok(!clockMatches({ clock: 7000, reference: 7 }, old))
})

test('新批真正来液以实际阀位为准，而不是换液工单时刻', () => {
  assert.equal(arrival, 44)
  const swap = workday.orders.find(order => order.id === 'swap')
  assert.notEqual(arrival, swap.at)
  assert.equal(workday.events.find(event => event.device === 'pump' && event.values[1] === 2).reference, 44)
})

test('清线时钟从实际阀位见证起算，不会早于新液到达', () => {
  const profile = lineProfile(site)
  const cleared = arrival + profile.delayMax + Math.ceil(profile.guaranteedClearMl / profile.flowMin)
  assert.equal(cleared, 63)
  // 若错误地从下单时刻起算，会得到 41，早于实际来液 44。
  const wrong = workday.orders.find(order => order.id === 'swap').at + profile.delayMax +
    Math.ceil(profile.guaranteedClearMl / profile.flowMin)
  assert.equal(wrong, 41)
  assert.ok(cleared > arrival && cleared > wrong)
})

test('备用链路按设备/重启号/序号去重，不因 relay 重复计数', () => {
  assert.equal(trace.duplicates.length, 1)
  const duplicate = trace.duplicates[0]
  assert.equal(duplicate.device, 'bench')
  assert.equal(workday.events[duplicate.index].relay, 'backhaul')
  assert.equal(duplicate.received, 87)
})

test('重连补来的老颜色值不抢占新批首个已达值', () => {
  const backfilled = trace.backfilled.at(-1)
  assert.equal(backfilled.device, 'old-color')
  assert.equal(backfilled.values[3], 2)
  // 新批首个已达值是到达更早的 scale 见证，而不是这块晚到的颜色值。
  assert.equal(trace.first[2].device, 'scale')
  assert.equal(trace.first[2].received, 53)
  assert.equal(trace.first[2].clockOk, true)
})

test('旧头只给平均值，新头按波段给有效区间，判定口径不同', () => {
  const [a1, b1] = site.lots['1']
  const [a2, b2] = site.lots['2']
  assert.ok(Math.max(a1, a2) > Math.min(b1, b2), '场地表给出的标定区间本身不重叠')
  const strong = classifySpectrum([2, 419, 426, 173, 180], scales)
  const transition = classifySpectrum([2, 394, 400, 0, 0], scales)
  assert.equal(strong.lot, 2)
  assert.equal(transition.lot, null)
  // 过渡窗里的第 58 块：均值落进新批区间，但区间下沿越界。旧头只取均值会认成新批，
  // 新头的多波段有效区间不会；再加上过渡窗口，这一块只能保留待验。
  const block58 = samples.blocks.find(block => block.block === 58).values
  const mean58 = block58.reduce((a, b) => a + b, 0) / block58.length
  assert.ok(mean58 >= a2 && mean58 <= b2, '均值落进新批区间')
  assert.equal(oldColorLot([2, mean58, 4, 2], site), 2, '只取均值会认成新批')
  assert.equal(classifySpectrum([0, Math.min(...block58), Math.max(...block58)], scales).lot, null,
    '有效区间下沿越界，新头不认成新批')
  const block44 = samples.blocks.find(block => block.block === 44).values
  const mean44 = block44.reduce((a, b) => a + b, 0) / block44.length
  assert.equal(classifySpectrum([0, Math.min(...block44), Math.max(...block44)], scales).lot, null,
    '过渡段第 44 块的有效区间越出已学习区间，同样不并入任何一批')
  assert.ok(mean44 > b1 && mean44 < a2, '旧批换液前的均值落在两批区间之间的真空带')
})

test('原码按编号保留，过渡窗内的块不并入任何一批', () => {
  const blocks = traceBlocks(samples, { scales, arrivalReference: arrival, site })
  assert.equal(blocks.length, samples.blocks.length)
  assert.deepEqual(blocks.map(block => block.block), samples.blocks.map(block => block.block))
  assert.equal(blocks.find(block => block.block === 37).lot, 1)
  assert.equal(blocks.find(block => block.block === 44).transition, true)
  assert.equal(blocks.find(block => block.block === 51).transition, true)
  assert.equal(blocks.find(block => block.block === 58).transition, true)
  assert.equal(blocks.find(block => block.block === 65).lot, 2)
  assert.ok(blocks.every(block => block.channel === samples.channel))
})

test('来液体积与清线几何', () => {
  const profile = lineProfile(site)
  assert.equal(profile.guaranteedClearMl, site.line.residueMl[1] + profile.tailMl)
  assert.ok(profile.tailMl > 0 && profile.tailMl <= profile.delayMax * profile.flowMax)
  assert.ok(samplePurity(0, 10, profile.guaranteedClearMl) < 0.5)
  assert.equal(samplePurity(profile.guaranteedClearMl, 10, profile.guaranteedClearMl), 1)
  assert.ok(earliestSampleStart(42, profile.guaranteedClearMl, 0.97) > 0)
  assert.ok(earliestClearEvidence(42, profile.guaranteedClearMl, 0.97) < profile.guaranteedClearMl + 42)
})

test('整容器服务证明的时限仍赶得上截止', () => {
  const profile = lineProfile(site)
  const collect = workday.orders.find(order => order.id === 'collect')
  const whole = wholeContainerClose(profile, site, {
    latestReference: collect.latest,
    startReference: collect.at
  })
  assert.equal(whole.feasible, true)
  assert.ok(whole.readyReference <= collect.latest)
  assert.equal(feasibleByDeadline(whole.neededPumpedMl, collect.at, collect.latest, site), true)
})

test('杯格：清线定位、误差覆盖格留验、之后才可用于校准', () => {
  const cells = buildCells(site, true)
  assert.equal(cells[0].id, 'inlet')
  assert.equal(cells.at(-1).end, site.cup.detachableInletMl + site.cup.graduatedCellsMl.reduce((a, b) => a + b, 0))
  const layout = evaluateCells(cells, 24, site.cup.scaleErrorMl)
  assert.equal(layout.boundaryCell, 'cell1')
  assert.deepEqual(layout.cells.filter(cell => cell.status === 'retained').map(cell => cell.id), ['cell1'])
  assert.deepEqual(layout.cells.filter(cell => cell.status === 'clean').map(cell => cell.id), ['cell2', 'cell3'])
  assert.equal(layout.usableMl, 52)
  const later = evaluateCells(cells, 50, site.cup.scaleErrorMl)
  assert.equal(later.boundaryCell, 'cell2')
  assert.deepEqual(later.cells.filter(cell => cell.status === 'clean').map(cell => cell.id), ['cell3'])
})

test('两笔操作不能共用同一段来液', () => {
  const good = [
    { kind: 'bypass', pumpedStart: 0, pumpedEnd: 14, ml: 14 },
    { kind: 'cup', pumpedStart: 14, pumpedEnd: 56, ml: 42 }
  ]
  assert.equal(assertDisjoint(good), true)
  assert.deepEqual(ledgerTotals(good), { bypass: 14, cup: 42, pumped: 56 })
  const overlap = [
    { kind: 'bypass', pumpedStart: 0, pumpedEnd: 14, ml: 14 },
    { kind: 'cup', pumpedStart: 10, pumpedEnd: 40, ml: 30 }
  ]
  assert.throws(() => assertDisjoint(overlap), /重叠|不连续/)
})

test('旧头落批只在标尺号匹配时成立', () => {
  assert.equal(oldColorLot([1, 204, 4, 1], site), 1)
  assert.equal(oldColorLot([2, 424, 4, 2], site), 2)
  assert.equal(oldColorLot([1, 424, 4, 1], site), null)
})
