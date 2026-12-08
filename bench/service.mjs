import {
  ceilDiv,
  buildCells,
  evaluateCells,
  makeSegment,
  assertDisjoint,
  ledgerTotals,
  lineProfile,
  samplePurity,
  earliestSampleStart,
  earliestClearEvidence,
  wholeContainerClose,
  feasibleByDeadline,
  holdCheck
} from './model.mjs'

const BATCHES = {
  1: { formula: 'C-101', head: 7, label: '旧批 C-101 / 标尺 1' },
  2: { formula: 'C-202', head: 8, label: '新批 C-202 / 标尺 2' }
}

/**
 * 合成台架。所有物理量来自场地表与来件；设备只被当作见证，
 * 真正限制流程的是实际阀位、量杯回读、泵流量与管长残留。
 */
export function createBench({ site, devices = [], workday, samples, scales, arrivalReference, trace, operator, blocks = [] }) {
  const profile = lineProfile(site)
  const swapOrder = workday.orders.find(order => order.id === 'swap')
  const swapAt = swapOrder?.at ?? 22
  const collectOrder = workday.orders.find(order => order.id === 'collect')
  const deadline = collectOrder?.latest ?? site.deadline
  const minimumPurity = site.cup.minimumPurityPct / 100

  // 清线时钟从“新液真正流出”的见证起算，而不是从换液工单下单起算：
  // 阀晚到多久，清线就晚多久。
  const clearFrom = arrivalReference ?? swapAt
  const clearAt = reference => reference + profile.delayMax +
    ceilDiv(profile.guaranteedClearMl, profile.flowMin)

  const lotView = lot => ({
    ...BATCHES[lot],
    firstArrival: trace.first[lot] ? {
      device: trace.first[lot].device,
      received: trace.first[lot].received,
      reference: trace.first[lot].reference,
      values: trace.first[lot].values
    } : null,
    purityPct: site.cup.minimumPurityPct,
    targetMl: site.cup.targetMl
  })

  const bench = {
    profile,
    deadline,
    arrivalReference,
    scales,

    /**
     * 旧头只给平均吸光度，靠标尺号落批；新头按多波段给有效区间。
     * 两批标定区间本身不重叠，但过渡段的平均值会落进某一批的区间——
     * 只看平均值就会把过渡段认成已达标的一批。新头给的是整段区间，
     * 边界会越出已学习区间，据此才能把它们判成过渡。
     */
    colorSeparability() {
      const o1 = site.lots['1']
      const o2 = site.lots['2']
      const shared = [Math.max(o1[0], o2[0]), Math.min(o1[1], o2[1])]
      const bandsOverlap = shared[1] >= shared[0]
      const meanLot = mean => (mean >= o1[0] && mean <= o1[1]) ? 1
        : (mean >= o2[0] && mean <= o2[1]) ? 2 : null
      const migrating = blocks
        .filter(block => block.transition)
        .map(block => ({ block, meanLot: meanLot(block.mean) }))
        .filter(({ meanLot }) => meanLot !== null)
        .map(({ block, meanLot }) => ({ block: block.block, mean: block.mean, readsAsLot: meanLot }))
      return {
        oldColorBands: { 1: o1, 2: o2 },
        bandsOverlap: bandsOverlap ? shared : null,
        oldColorAverageAloneDistinct: !bandsOverlap,
        averageMigratesAcrossBands: migrating,
        note: '两批标定区间' + (bandsOverlap ? '重叠' : '不重叠') +
          '；但过渡段的平均值会落进某一批区间（见 averageMigratesAcrossBands），' +
          '旧头只看平均吸光度会把这些段认成已达标。须用新头的整段有效区间并圈出过渡窗。',
        spectralScales: scales
      }
    },

    /** 新批真正开始流来（实际阀位见证）到能出具带纯度结果之间的时间账。 */
    arrivalReport() {
      const cleared = clearAt(clearFrom)
      return {
        swapOrderAt: swapAt,
        actualValveMovedAt: arrivalReference,
        valveLagSeconds: arrivalReference - swapAt,
        guaranteedClearMl: profile.guaranteedClearMl,
        tailMl: profile.tailMl,
        clearsAtReference: cleared,
        clearsSecondsAfterValveMoved: cleared - arrivalReference,
        transitionBlocks: trace.records
          .filter(record => record.device === 'spectral' && record.reference >= swapAt)
          .map(record => ({ reference: record.reference, values: record.values }))
      }
    },

    /** 检测人员可领取的两种证明：小样纯度，或整容器范围的服务证明。 */
    collectOptions() {
      const [minAccepted, maxAccepted] = collectOrder?.acceptedMl ?? [site.cup.partialMl, site.cup.targetMl]
      // 泵只能在真正的来液见证之后才开始计算已泵出体积：下单时刻早于实际
      // 到达时，按到达时刻起算才不会夸大剩余时间。
      const startReference = Math.max(collectOrder?.at ?? 31, clearFrom)
      const smallMl = Math.min(Math.max(collectOrder?.requiredMl ?? minAccepted, minAccepted), maxAccepted)
      const donePumpedMl = earliestClearEvidence(smallMl, profile.guaranteedClearMl, minimumPurity)
      const small = {
        kind: 'small-evidence',
        ml: smallMl,
        pumpedMlAtStart: Math.ceil(earliestSampleStart(smallMl, profile.guaranteedClearMl, minimumPurity)),
        pumpedMlAtDone: Math.ceil(donePumpedMl),
        provenPurityPct: site.cup.minimumPurityPct,
        secondsAtWorstFlow: ceilDiv(donePumpedMl, profile.flowMin),
        readyReference: startReference + ceilDiv(Math.ceil(donePumpedMl), profile.flowMin),
        feasible: feasibleByDeadline(Math.ceil(donePumpedMl), startReference, deadline, site)
      }
      const whole = wholeContainerClose(profile, site, { latestReference: deadline, startReference })
      return {
        minAcceptedMl: minAccepted,
        maxAcceptedMl: maxAccepted,
        requestedMl: collectOrder?.requiredMl ?? minAccepted,
        swapAtReference: swapAt,
        actualValveMovedAt: arrivalReference,
        clearsAtReference: clearAt(clearFrom),
        small,
        whole: {
          ...whole,
          note: '等服务证明整个容器：清线后继续灌满 ' + site.cup.targetMl + ' 毫升并稳定。'
        }
      }
    },

    /**
     * 旁路取样能最快给出清线证明，但旁路一开就是减一份进杯份额：
     * 同一段来液不能既当取样又留杯，杯内可领的毫升相应减少。
     */
    bypassPlan({ pumpedMl = profile.guaranteedClearMl } = {}) {
      const start = Math.max(0, pumpedMl)
      const bypassMl = site.bypass.sampleMl
      const segment = makeSegment('bypass', start, bypassMl, 'transition/clear evidence')
      const purity = samplePurity(start, bypassMl, profile.guaranteedClearMl)
      return {
        valveToBypass: 2,
        bypassOpenAtPumpedMl: start,
        bypassMl,
        samplePurity: Number(purity.toFixed(3)),
        provesClearLine: purity >= minimumPurity,
        cupShareLossMl: bypassMl,
        latestCupMl: site.cup.targetMl - bypassMl,
        note: '旁路取样能最快给出清线证明；这段 ' + bypassMl + ' 毫升不再进入已约好的校准杯。'
      }
    },

    /**
     * 杯格与清线。只有量杯回读能指出清线发生在哪个格；回读误差
     * ±scaleErrorMl 覆盖的格保留待验，之前的格是过渡段，之后才可用于校准。
     * clearCupMl 必须来自量杯回读（见 cupFromScale），这里只做几何判定。
     */
    cupLayout({ clearCupMl, inletInstalled = true }) {
      if (!(clearCupMl > 0)) throw new Error('清线位置必须来自量杯回读，缺少有效读数')
      const cells = buildCells(site, inletInstalled)
      const evaluated = evaluateCells(cells, clearCupMl, site.cup.scaleErrorMl)
      const retained = evaluated.cells.filter(cell => cell.status === 'retained')
      const cleanCells = evaluated.cells.filter(cell => cell.kind === 'cell' && cell.status === 'clean')
      return {
        inletInstalled,
        clearCupMl,
        scaleErrorMl: site.cup.scaleErrorMl,
        cells: evaluated.cells,
        usableMl: evaluated.usableMl,
        retainedMl: evaluated.retainedMl,
        transitionMl: evaluated.transitionMl,
        boundaryCell: evaluated.boundaryCell,
        calibratedCells: cleanCells.map(cell => cell.id),
        retainedForRetest: retained.map(cell => cell.id),
        inletCell: inletInstalled ? cells[0].id : null,
        note: '清线只能定位到 ' + (evaluated.boundaryCell ?? '无') + '；误差 ±' + site.cup.scaleErrorMl +
          ' 毫升覆盖的格保留待验，完全落在清线之后的格才可用于校准。'
      }
    },

    /** 样杯持有时间与探头标定误差：超限的样不能证明来源，只能保留待验。 */
    cupHold({ heldSeconds, probe = 'spectral' } = {}) {
      const device = devices.find(candidate => candidate.name === probe)
      const clockErrorSeconds = device?.maxErrorSeconds ?? 0
      return holdCheck({
        heldSeconds,
        maxHoldSeconds: site.cup.holdLimitSeconds ?? 30,
        clockErrorSeconds,
        probeErrorSeconds: clockErrorSeconds
      })
    },

    /** 量杯回读是清线位置的唯一来源：读杯号、持样毫升与出口，再判杯格。 */
    async cupFromScale({ cup, inletInstalled = true } = {}) {
      if (!operator) throw new Error('未接设备，无法取得量杯回读')
      const read = await operator.read('scale')
      if (read.status !== 'ok') throw new Error('量杯回读失败')
      const [readCup, ml, outlet, loaded, check] = read.values
      if (cup !== undefined && readCup !== cup) throw new Error('量杯回读杯号 ' + readCup + ' 与约定 ' + cup + ' 不符')
      if (outlet !== 2) throw new Error('量杯回读出口仍为 ' + outlet + '，不是新批')
      if (!loaded) throw new Error('量杯回读未装样，清线无法定位')
      return {
        cup: readCup,
        ml,
        outlet,
        check,
        ...bench.cupLayout({ clearCupMl: ml, inletInstalled })
      }
    },

    /**
     * 来源不确实的过渡段留在册，独立且已合格的试头可以领取“当时”的
     * 标定结果；它不并入任何一批，只作过渡见证。
     */
    transitionCustody({ claimedBy = 13 } = {}) {
      const retained = blocks.filter(block => block.transition)
      const producingHeads = [BATCHES[1].head, BATCHES[2].head]
      return {
        retainedBlocks: retained.map(block => ({
          block: block.block,
          channel: block.channel,
          values: samples.blocks.find(item => item.block === block.block).values,
          mean: block.mean,
          note: '来源不确实，保留待验'
        })),
        claimedBy,
        independent: !producingHeads.includes(claimedBy),
        eligible: retained.length > 0 && !producingHeads.includes(claimedBy),
        note: '过渡段保留；独立已合格的试头 ' + claimedBy + ' 可领取当时的标定结果，但不并入第 1/2 批。'
      }
    },

    /** 来液台账：同一段来液不能既当取样又留杯，重叠即拒。 */
    ledger(entries) {
      const totals = ledgerTotals(entries)
      assertDisjoint(entries)
      return { entries, totals }
    },

    /** 旁路先被取样，同一段的杯份额按守恒自动扣减，绝不复用同一段。 */
    allocate({ sampleMl, cupMl, from = 0 }) {
      const sample = makeSegment('bypass', from, sampleMl, 'bypass evidence')
      const cup = makeSegment('cup', sample.pumpedEnd, cupMl, 'calibration cup')
      const totals = ledgerTotals([sample, cup])
      assertDisjoint([sample, cup], { requireComplete: false })
      return { entries: [sample, cup], totals }
    },

    /** 提交新批来件后真正驱动阀台，并核对实测回读。 */
    async commitCollect({ mode = 'small' } = {}) {
      const options = bench.collectOptions()
      const chosen = mode === 'whole' ? options.whole : options.small
      if (!chosen.feasible) throw new Error(mode + ' 在截止前赶不上，不能承诺')
      const lot = 2
      const head = BATCHES[lot].head
      const claimMl = mode === 'whole' ? options.maxAcceptedMl : options.small.ml
      const receipt = 90
      if (!operator) throw new Error('未接设备，不能驱动阀台')

      const pumpTarget = [2, 2, site.line.steadyFlowMlPerSec[0], site.line.steadyFlowMlPerSec[1], 42]
      await operator.config('pump', pumpTarget, { clock: 60 })
      const pumpRead = await operator.read('pump')
      if (pumpRead.values[0] !== 2 || pumpRead.values[1] !== 2) {
        throw new Error('实际阀位仍为 ' + pumpRead.values[1] + '，新批未真正流出')
      }

      const cup = 72
      await operator.sample('scale', [cup, claimMl, 2, 1, 12], { clock: 74 })
      const scaleRead = await operator.read('scale')
      if (scaleRead.values[0] !== cup) throw new Error('量杯回读杯号不符')
      if (scaleRead.values[2] !== 2) throw new Error('量杯回读出口仍为 ' + scaleRead.values[2])
      if (Math.abs(scaleRead.values[1] - claimMl) > site.cup.scaleErrorMl) {
        throw new Error('量杯实测 ' + scaleRead.values[1] + ' 毫升与承诺 ' + claimMl + ' 不符')
      }

      await operator.config('bench', [head, lot, claimMl, receipt], { clock: 80 })
      const benchRead = await operator.read('bench')
      if (benchRead.values[1] !== lot || Math.abs(benchRead.values[2] - claimMl) > site.cup.scaleErrorMl) {
        throw new Error('工作台未按新批签收')
      }

      return {
        mode,
        lot,
        formula: BATCHES[lot].formula,
        claimMl,
        receipt,
        actualValve: pumpRead.values[1],
        pump: pumpRead.values,
        cup,
        scale: scaleRead.values,
        bench: benchRead.values,
        calibratedRangeMl: mode === 'whole' ? site.cup.targetMl : claimMl
      }
    },

    /** 同一工作台接新的传感头工单：换批会改变它实际可用的标尺。 */
    async issueHead({ head = 13, requestedScale = 2, newLot = 2 } = {}) {
      if (!operator) throw new Error('未接设备，不能驱动工作台')
      if (requestedScale !== newLot) {
        throw new Error('传感头申请标尺 ' + requestedScale + '，但当前可领取的是第 ' + newLot + ' 批')
      }
      await operator.config('bench', [head, newLot, site.cup.partialMl, 91], { clock: 82 })
      const readback = await operator.read('bench')
      if (readback.values[0] !== head) throw new Error('工作台试头号回读不符')
      if (readback.values[1] !== newLot) throw new Error('工作台实际登记批号 ' + readback.values[1] + ' 与新批不符')
      return {
        head,
        requestedScale,
        availableScale: readback.values[1],
        formula: BATCHES[newLot].formula,
        signedMl: readback.values[2],
        note: '换批后此头实际能用的标尺是第 ' + readback.values[1] + ' 批（' + BATCHES[newLot].formula +
          '，标尺号 ' + readback.values[1] + '）。它只能按这一批的标定出具读数；换批前用过的旧标尺不再适用。'
      }
    },

    /** 可直接交给检测人员的批次与来源。 */
    handoff() {
      const retainedOld = {
        ...BATCHES[1],
        cup: 71,
        requiredMl: workday.orders.find(order => order.id === 'old')?.requiredMl ?? site.cup.partialMl,
        firstArrival: lotView(1).firstArrival,
        note: '已确认领取的旧批保留其当时配方与实物杯号。'
      }
      return {
        acceptedLot: 2,
        acceptedScale: 2,
        formula: BATCHES[2].formula,
        oldLotRetained: retainedOld,
        newLotFirstArrival: lotView(2).firstArrival,
        purityPct: site.cup.minimumPurityPct,
        deadline,
        note: '新批首个已达值以网关到达为准，补来的老颜色值未抢占。'
      }
    }
  }

  return bench
}
