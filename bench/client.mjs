import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

/**
 * 与台架设备交换一条请求。TCP 按换行分隔，HTTP 走 POST /register。
 * 每次请求独立建连，避免与台架的动态端口生命周期互相影响。
 */
export async function exchange(port, wire, request, { timeoutMs = 2300 } = {}) {
  const body = JSON.stringify(request)
  const signal = AbortSignal.timeout(timeoutMs)
  if (wire === 'http') {
    const response = await fetch('http://127.0.0.1:' + port + '/register', { method: 'POST', body, signal })
    if (response.status !== 200) throw new Error('台架返回 HTTP ' + response.status)
    return response.json()
  }
  const socket = connect(port, '127.0.0.1')
  const lines = createInterface({ input: socket })
  try {
    await once(socket, 'connect', { signal })
    const response = once(lines, 'line', { signal })
    socket.write(body + '\n')
    return JSON.parse((await response)[0])
  } finally {
    lines.close()
    socket.destroy()
  }
}

/**
 * 接到多台台架端口上的操作端。每台设备保留独立请求编号与一个单调
 * 递增的台架时钟，便于用 read 核对“写下去”和“现场实到”不是一回事。
 * registry 形如 { pump: { port, wire }, scale: { port, wire } }。
 */
export function createOperator(registry, { clock = 0 } = {}) {
  const nextId = new Map()
  let benchClock = clock

  const entryOf = name => {
    const entry = registry[name]
    if (!entry) throw new Error('台架未登记设备: ' + name)
    return entry
  }

  const describe = async (name, verb, { values, samples } = {}) => {
    const entry = entryOf(name)
    const id = nextId.get(name) ?? 0
    nextId.set(name, (id + 1) & 65535)
    const request = { id, verb }
    if (values !== undefined) {
      request.clock = (benchClock + id) & 65535
      request.values = values
    }
    if (samples !== undefined) request.samples = samples
    benchClock = (benchClock + 1) & 65535
    const response = await exchange(entry.port, entry.wire, request)
    if (response.status !== 'ok' && response.status !== 'read-only') {
      throw new Error(name + ' 拒绝请求: ' + response.status)
    }
    return response
  }

  return {
    read: name => describe(name, 'read'),
    config: (name, values, extra = {}) => describe(name, 'config', { values, ...extra }),
    sample: (name, values, extra = {}) => describe(name, 'sample', { values, ...extra }),
    reset: async name => {
      const entry = entryOf(name)
      const id = (nextId.get(name) ?? 0) & 65535
      const response = await exchange(entry.port, entry.wire, { id, verb: 'reset' })
      nextId.set(name, 0)
      return response
    }
  }
}
