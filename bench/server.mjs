// 合成台架 HTTP 服务：把平台侧的操作包成可脚本调用的本地接口，
// 并在每次要动设备时真正驱动阀台、核对回读，再给出交接结论。

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createOperator } from './client.mjs'
import { createBench } from './service.mjs'
import {
  ingestWorkday,
  learnSpectralScales,
  actualArrivalReference,
  traceBlocks,
  lineProfile
} from './model.mjs'

const [port = '0', inventoryPath = 'data/site.json', workdayPath = 'data/workday.json',
  samplesPath = 'data/samples.json', registryArg] = process.argv.slice(2)

const siteDoc = JSON.parse(await readFile(inventoryPath, 'utf8'))
const workday = JSON.parse(await readFile(workdayPath, 'utf8'))
const samples = JSON.parse(await readFile(samplesPath, 'utf8'))
// 可选：设备端口来自环境变量或第五个参数，形如 "pump:1,scale:1,bench:1"
const registry = parseRegistry(registryArg ?? process.env.BENCH_PORTS ?? '')

const arrivalReference = actualArrivalReference(workday.events)
const seed = ingestWorkday(workday, siteDoc.devices, siteDoc.site,
  learnSpectralScales(workday.events, arrivalReference), arrivalReference)
const trace = seed
const scales = learnSpectralScales(seed.records, arrivalReference)
const blocks = traceBlocks(samples, { scales, arrivalReference, site: siteDoc.site })
const operator = createOperator(registry, { clock: 31 })

const bench = createBench({
  site: siteDoc.site,
  devices: siteDoc.devices,
  workday,
  samples,
  scales,
  arrivalReference,
  trace,
  operator,
  blocks
})
function parseRegistry(text) {
  const registry = {}
  for (const pair of String(text).split(',').map(part => part.trim()).filter(Boolean)) {
    const [name, portNumber] = pair.split(':')
    if (!name || !portNumber) throw new Error('设备端口格式应为 name:port')
    const device = siteDoc.devices.find(candidate => candidate.name === name)
    if (!device) throw new Error('设备端口引用了未登记设备: ' + name)
    registry[name] = { port: Number(portNumber), wire: device.wire }
  }
  return registry
}

const routes = {
  '/health': () => ({ name: 'dye-bench', status: 'ok', arrivalReference, profile: lineProfile(siteDoc.site) }),
  '/arrival': () => bench.arrivalReport(),
  '/separability': () => bench.colorSeparability(),
  '/blocks': () => blocks,
  '/handoff': () => bench.handoff(),
  '/collect/options': () => bench.collectOptions(),
  '/bypass/plan': body => bench.bypassPlan(body.reference ?? 31),
  '/cup/layout': body => bench.cupLayout({ clearCupMl: body.clearCupMl, inletInstalled: body.inletInstalled ?? true }),
  '/cup/read': body => bench.cupFromScale({ cup: body.cup }),
  '/cup/hold': body => bench.cupHold({ heldSeconds: body.heldSeconds, probe: body.probe }),
  '/transition/custody': body => bench.transitionCustody({ claimedBy: body.claimedBy ?? 13 }),
  '/ledger/allocate': body => bench.allocate({ sampleMl: body.sampleMl, cupMl: body.cupMl, from: body.from ?? 0 }),
  '/operate/collect': body => bench.commitCollect({ mode: body.mode ?? 'small' }),
  '/operate/head': body => bench.issueHead(body)
}

const server = createServer(async (req, res) => {
  const respond = (code, payload) => {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Handoff-Changed': 'true'
    })
    res.end(JSON.stringify(payload))
  }
  if (req.method !== 'POST' && req.method !== 'GET') {
    res.setHeader('Allow', 'GET,POST')
    return respond(405, { status: 'method-not-allowed' })
  }
  let raw = ''
  try {
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > 64 * 1024) return respond(413, { status: 'too-large' })
    }
    const body = raw ? JSON.parse(raw) : {}
    const route = routes[req.url.split('?')[0]]
    if (!route) return respond(404, { status: 'not-found' })
    const result = await route(body)
    respond(200, { status: 'ok', ...result })
  } catch (error) {
    respond(409, { status: 'refused', reason: error.message })
  }
})

server.listen(Number(port), '127.0.0.1', () => {
  console.log(JSON.stringify({
    name: 'dye-bench',
    wire: 'http',
    port: server.address().port,
    arrivalReference,
    devices: Object.keys(registry)
  }))
})
