// 合成台架的纯计算部分：时钟回绕、来件去重、首批已达值、
// 过渡段几何、杯格判定与来夜体积台账。这里不碰网络，便于单测。

export const WRAP = 65536
export const counter = n => Number.isInteger(n) && n >= 0 && n <= 65535
export const mod = (n, m = WRAP) => ((n % m) + m) % m
export const ceilDiv = (a, b) => Math.ceil(a / b)

/** 设备本机秒 = 班次时间 + 场地偏移（均按 16 位回绕）。 */
export const expectedClock = (reference, offset) => mod(reference + offset)

export function clockDistance(a, b) {
  const direct = Math.abs(a - b)
  return Math.min(direct, WRAP - direct)
}

export function clockMatches(event, device) {
  return clockDistance(event.clock, expectedClock(event.reference, device.offset)) <= device.maxErrorSeconds
}

/**
 * 旧头只给平均吸光度，靠标尺号落批；吸光度区间来自场地表。
 * 新头按多个波段给有效区间，区间由传感头自己报，不能拿旧头的
 * 平均色值区间直接套。
 */
export function oldColorLot(values, site) {
  const scale = values[3]
  const avg = values[1]
  if (scale === 1 && avg >= site.lots['1'][0] && avg <= site.lots['1'][1]) return 1
  if (scale === 2 && avg >= site.lots['2'][0] && avg <= site.lots['2'][1]) return 2
  return null
}

/** 从新头自己的观测里学习各批的有效区间（每个入参都是值班观测）。 */
export function learnSpectralScales(records, arrivalReference) {
  const before = records.filter(r => r.device === 'spectral' && r.reference < arrivalReference).at(-1)
  const after = records.find(r => r.device === 'spectral' && r.reference >= arrivalReference)
  if (!before || !after) throw new Error('缺少新旧两批的传感头观测，无法学习有效区间')
  return {
    1: { band1: [before.values[1], before.values[2]], band2: [before.values[3], before.values[4]] },
    2: { band1: [after.values[1], after.values[2]], band2: [after.values[3], after.values[4]] }
  }
}

/** 只有整段有效区间落在某批区间里才算该批；跨区间即为来源不确实的过渡。 */
export function classifySpectrum(values, scales) {
  const low = values[1]
  const high = values[2]
  for (const key of [1, 2]) {
    const range = scales[key].band1
    if (low >= range[0] && high <= range[1]) return { lot: key, low, high }
  }
  return { lot: null, low, high }
}

/** 一批真正开始流来，以泵的实际阀位见证为准，而不是换液工单的下单时刻。 */
export function actualArrivalReference(records) {
  const moved = records.find(record => record.device === 'pump' && record.values[1] === 2)
  return moved ? moved.reference : null
}

export function cupToLot(orders) {
  const map = new Map()
  for (const order of orders) {
    if (Number.isInteger(order.lot) && Number.isInteger(order.cup)) map.set(order.cup, order.lot)
  }
  return map
}

export function guessLot(event, site, cupMap, scales) {
  const v = event.values ?? []
  switch (event.device) {
    case 'old-color':
      return oldColorLot(v, site)
    case 'spectral':
      return classifySpectrum(v, scales).lot
    case 'scale':
      return cupMap.get(v[0]) ?? null
    case 'bench':
      return v[1] === 1 ? 1 : v[1] === 2 ? 2 : null
    default:
      return null
  }
}

/**
 * 原码小块按编号保留（编号即班次秒）。过渡窗口里的块即使均值恰好
 * 仍落在某批区间，也按来源不确实保留，不并入任何一批。
 */
export function traceBlocks(samples, { scales, arrivalReference, site }) {
  const clearSeconds = site
    ? lineProfile(site).delayMax + ceilDiv(lineProfile(site).guaranteedClearMl, lineProfile(site).flowMin)
    : 0
  const windowEnd = arrivalReference == null ? Infinity : arrivalReference + clearSeconds
  return samples.blocks.map(block => {
    const values = block.values
    const mean = values.reduce((sum, n) => sum + n, 0) / values.length
    const lo = Math.min(...values)
    const hi = Math.max(...values)
    const rawLot = classifySpectrum([0, lo, hi], scales).lot
    const meanLot = classifySpectrum([0, mean, mean], scales).lot
    let lot = null
    let note = '过渡窗内，来源不确实，保留待验'
    if (arrivalReference != null && block.block < arrivalReference) {
      lot = meanLot
      note = lot === null ? '换液前，未落在已学习区间' : '换液前第 ' + lot + ' 批'
    } else if (arrivalReference != null && block.block > windowEnd) {
      lot = meanLot
      note = lot === null ? '换液后，未落在已学习区间' : '换液后第 ' + lot + ' 批'
    } else if (arrivalReference == null) {
      lot = rawLot
      note = lot === null ? note : '落在第 ' + lot + ' 批区间'
    }
    return {
      channel: samples.channel,
      block: block.block,
      count: values.length,
      min: lo,
      max: hi,
      mean: Number(mean.toFixed(3)),
      lot,
      transition: lot === null,
      note
    }
  })
}

/**
 * 交班资料整理。
 * - relay 备用链路转来的同一次采样按 device/boot/sequence 去重，不重复计入。
 * - 是否“已达”看网关 received，而不是设备本机 clock 或班次 reference。
 * - 重连补来的老颜色值即使晚到、也能对上新批标尺，也不能抢走首个已达值。
 */
export function ingestWorkday(workday, devices, site, scales, arrivalReference) {
  const deviceMap = new Map(devices.map(device => [device.name, device]))
  const cupMap = cupToLot(workday.orders)
  const seen = new Map()
  const records = []

  for (const [index, event] of workday.events.entries()) {
    const device = deviceMap.get(event.device)
    if (!device) throw new Error('班次资料引用了未登记设备: ' + event.device)
    const key = [event.device, event.boot, event.sequence].join('/')
    const duplicate = seen.has(key)
    const relay = Boolean(event.relay)
    const clockOk = clockMatches(event, device)
    const record = {
      ...event,
      index,
      duplicate,
      relay,
      clockOk,
      lotGuess: duplicate ? seen.get(key).lotGuess : guessLot(event, site, cupMap, scales)
    }
    if (!duplicate) seen.set(key, record)
    records.push(record)
  }

  const first = {}
  for (const lot of [1, 2]) {
    const candidates = records
      .filter(record => !record.duplicate && !record.relay && record.clockOk && record.lotGuess === lot)
      .sort((a, b) => a.received - b.received || a.index - b.index)
    first[lot] = candidates[0] ?? null
  }

  // 重连补来的老颜色值：到达晚于另一头对新批的首个已达值，不能拿去顶替。
  const otherArrival = lot => Math.min(...records
    .filter(record => !record.duplicate && !record.relay && record.clockOk &&
      record.lotGuess === lot && record.device !== 'old-color')
    .map(record => record.received))
  const backfilled = records.filter(record =>
    record.device === 'old-color' && record.lotGuess === 2 &&
    record.received > otherArrival(2))

  return { records, first, duplicates: records.filter(record => record.duplicate),
    backfilled, arrivalReference, cupMap }
}

/**
 * 过渡段体量。残留量给出混液段的本体；流速误差与管长（延迟）只影响
 * 97% 纯度门限之外的一小截拖尾。这个拖尾按最不利的流速、管长与
 * 允许的 3% 旧液折算，作为“保证清线”的体积上界。
 */
export function lineProfile(site) {
  const [delayMin, delayMax] = site.line.delaySeconds
  const [residueMin, residueMax] = site.line.residueMl
  const [flowMin, flowMax] = site.line.steadyFlowMlPerSec
  const threshold = site.cup.minimumPurityPct / 100
  const tailMl = ceilDiv(flowMax * delayMax * (1 - threshold), 1)
  const guaranteedClearMl = residueMax + tailMl
  const sampleMl = site.bypass.sampleMl
  return {
    delayMin, delayMax,
    residueMin, residueMax,
    flowMin, flowMax,
    tailMl,
    guaranteedClearMl,
    sampleMl,
    evidenceWindowMl: sampleMl,
    pollMl: Math.max(1, ceilDiv(sampleMl, 2))
  }
}

/** 已泵出 d 毫升时，流里旧液的瞬时体积分数（线内混液按清线体积线性衰减）。 */
export function oldFractionAt(deliveredMl, clearMl) {
  return Math.max(0, 1 - deliveredMl / clearMl)
}

/**
 * 样杯持有时间与探头标定：同一小段在杯中放得越久，采样延迟越大。
 * 若超过持有上限，这块样已不能证明它当时来自哪一批，按来源不确实保留。
 */
export function holdCheck({ heldSeconds, maxHoldSeconds, clockErrorSeconds, probeErrorSeconds }) {
  const slack = heldSeconds - (clockErrorSeconds + probeErrorSeconds)
  return {
    heldSeconds,
    maxHoldSeconds,
    clockErrorSeconds,
    probeErrorSeconds,
    withinHold: slack <= maxHoldSeconds,
    sourceCertain: slack <= maxHoldSeconds,
    reason: slack <= maxHoldSeconds
      ? '样杯在持有上限内，来源可追溯到当时来液。'
      : '样杯已超持有上限（含时钟与探头标定误差），这块样来源不确实，不能当作当前批。'
  }
}

const integral = (d, clearMl) => {
  const x = Math.max(0, Math.min(d, clearMl))
  return x - (x * x) / (2 * clearMl)
}

/** [start, start+ml] 这段来液里旧液的毫升数。 */
export function oldVolumeInRange(startMl, ml, clearMl) {
  return Math.max(0, integral(startMl + ml, clearMl) - integral(startMl, clearMl))
}

/** 从已泵出 startMl 处取 ml 毫升，纯度（新液占比）。 */
export function samplePurity(startMl, ml, clearMl) {
  if (ml <= 0) return 0
  const purity = 1 - oldVolumeInRange(startMl, ml, clearMl) / ml
  return Math.max(0, Math.min(1, purity))
}

/** 要在保证纯度下取 ml 毫升，最早可在已泵出多少毫升时开始取。 */
export function earliestSampleStart(ml, clearMl, minimumPurity) {
  let lo = 0
  let hi = clearMl
  for (let i = 0; i < 40; i += 1) {
    const mid = (lo + hi) / 2
    if (samplePurity(mid, ml, clearMl) >= minimumPurity) hi = mid
    else lo = mid
  }
  return hi
}

/** 该样量在保证纯度下最早带上来的清线证据点（已泵出毫升）。 */
export function earliestClearEvidence(ml, clearMl, minimumPurity) {
  return earliestSampleStart(ml, clearMl, minimumPurity) + ml
}

/**
 * 服务证明（整容器校准范围）：按最不利流速，在满杯 deadline 前
 * 一直流到新液把整个杯子灌满并稳定，才算覆盖整容器的范围。
 */
export function wholeContainerClose(profile, site, { latestReference, startReference }) {
  const neededPumpedMl = profile.guaranteedClearMl + site.cup.targetMl
  const duration = ceilDiv(neededPumpedMl, profile.flowMin)
  return {
    kind: 'whole-container',
    neededPumpedMl,
    durationSeconds: duration,
    readyReference: startReference + duration,
    feasible: startReference + duration <= latestReference
  }
}

/** 按最不利流速估时，低于迟早可用的上界就算赶得上截止。 */
export function feasibleByDeadline(pumpedMl, startReference, latestReference, site) {
  const duration = ceilDiv(pumpedMl, site.line.steadyFlowMlPerSec[0])
  return startReference + duration <= latestReference
}

/** 杯中可拆前置格 + 三只刻度格，累计体积从入杯口算起。 */
export function buildCells(site, inletInstalled) {
  const cells = []
  let cursor = 0
  if (inletInstalled) {
    cursor += site.cup.detachableInletMl
    cells.push({
      id: 'inlet',
      kind: 'inlet',
      ml: site.cup.detachableInletMl,
      start: 0,
      end: cursor
    })
  }
  for (const [index, ml] of site.cup.graduatedCellsMl.entries()) {
    const start = cursor
    cursor += ml
    cells.push({ id: 'cell' + (index + 1), kind: 'cell', ml, start, end: cursor })
  }
  return cells
}

/**
 * 量杯回读只能把清线定位到一个杯格。刻度误差 ±scaleErrorMl 覆盖到的
 * 那一格必须保留待验；完全落在清线之后的格才可用于校准；之前的格是
 * 来源不可靠的过渡段。
 */
export function evaluateCells(cells, clearCupMl, scaleErrorMl) {
  const lower = clearCupMl - scaleErrorMl
  const upper = clearCupMl + scaleErrorMl
  const mapped = cells.map(cell => {
    let status
    if (cell.end < lower) status = 'transition'
    else if (cell.start > upper) status = 'clean'
    else status = 'retained'
    return { ...cell, status }
  })
  const usableMl = mapped
    .filter(cell => cell.kind === 'cell' && cell.status === 'clean')
    .reduce((sum, cell) => sum + cell.ml, 0)
  const retainedMl = mapped
    .filter(cell => cell.status === 'retained')
    .reduce((sum, cell) => sum + cell.ml, 0)
  const transitionMl = mapped
    .filter(cell => cell.status === 'transition')
    .reduce((sum, cell) => sum + cell.ml, 0)
  const boundaryCell = mapped.find(cell => cell.status === 'retained')?.id ?? null
  return { cells: mapped, usableMl, retainedMl, transitionMl, boundaryCell }
}

/**
 * 来液台账：每一段来液只归属一个去向（入杯或旁路取样），不得重复记账。
 * 每段都带已泵出体积坐标，便于核错与守恒检查。
 */
export function makeSegment(kind, pumpedStart, ml, source, extra = {}) {
  return { kind, pumpedStart, pumpedEnd: pumpedStart + ml, ml, source, ...extra }
}

export function ledgerTotals(ledger) {
  return ledger.reduce((totals, entry) => {
    totals[entry.kind] = (totals[entry.kind] ?? 0) + entry.ml
    totals.pumped = (totals.pumped ?? 0) + entry.ml
    return totals
  }, {})
}

export function assertDisjoint(ledger, { requireComplete = true } = {}) {
  const sorted = [...ledger].sort((a, b) => a.pumpedStart - b.pumpedStart)
  let cursor = requireComplete ? 0 : sorted[0]?.pumpedStart ?? 0
  for (const entry of sorted) {
    if (entry.pumpedStart !== cursor) {
      throw new Error('来液台账不连续或两笔操作重叠：' + entry.kind + '@' + entry.pumpedStart + ' 期望 ' + cursor)
    }
    if (entry.pumpedEnd <= entry.pumpedStart) throw new Error('来液段体积必须为正')
    cursor = entry.pumpedEnd
  }
  return true
}
