// 操作员的命令行走查：按换批顺序驱动台架，逐段打印交接结论。
// 用法：npm run bench -- [small|whole]，默认 small。
import { readFile } from 'node:fs/promises'
import { createOperator } from './client.mjs'
import { createBench } from './service.mjs'
import {
  ingestWorkday,
  learnSpectralScales,
  actualArrivalReference,
  traceBlocks
} from './model.mjs'

const [mode = 'small', registryArg = process.env.BENCH_PORTS ?? ''] = process.argv.slice(2)

const siteDoc = JSON.parse(await readFile('data/site.json', 'utf8'))
const workday = JSON.parse(await readFile('data/workday.json', 'utf8'))
const samples = JSON.parse(await readFile('data/samples.json', 'utf8'))

const arrival = actualArrivalReference(workday.events)
const broad = { 1: { band1: [0, 9999], band2: [0, 9999] }, 2: { band1: [0, 9999], band2: [0, 9999] } }
const pre = ingestWorkday(workday, siteDoc.devices, siteDoc.site, broad, arrival)
const scales = learnSpectralScales(pre.records, arrival)
const trace = ingestWorkday(workday, siteDoc.devices, siteDoc.site, scales, arrival)
const blocks = traceBlocks(samples, { scales, arrivalReference: arrival, site: siteDoc.site })

const registry = Object.fromEntries(String(registryArg).split(',').map(part => part.trim())
  .filter(Boolean)
  .map(pair => {
    const [name, port] = pair.split(':')
    const device = siteDoc.devices.find(candidate => candidate.name === name)
    if (!device) throw new Error('设备端口引用了未登记设备: ' + name)
    return [name, { port: Number(port), wire: device.wire }]
  }))

const operator = createOperator(registry, { clock: 44 })
const bench = createBench({
  site: siteDoc.site, devices: siteDoc.devices, workday, samples,
  scales, arrivalReference: arrival, trace, operator, blocks
})

log('新批真正来液', bench.arrivalReport())
log('检测人员可领取的批次与来源', bench.handoff())
log('两种证明', bench.collectOptions())
log('旁路取样代价', bench.bypassPlan({ pumpedMl: bench.profile.guaranteedClearMl }))
log('过渡段保留', bench.transitionCustody({ claimedBy: 13 }))

if (!registry.pump) {
  console.error('未提供设备端口（BENCH_PORTS 或第二参数），只打印来源结论，未驱动阀台。')
} else {
  log('提交新批来件并驱动阀台', await bench.commitCollect({ mode }))
  log('同一工作台接新的传感头工单', await bench.issueHead({ head: 13, requestedScale: 2, newLot: 2 }))
}

function log(title, value) {
  console.log('\n## ' + title)
  console.log(JSON.stringify(value, null, 2))
}
