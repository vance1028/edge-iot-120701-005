import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { connect } from 'node:net'

/** 启动一台台架设备，等待它输出 name/wire/port。 */
export async function startDevice(name, { inventory = 'data/site.json', timeoutMs = 2500 } = {}) {
  const child = spawn(process.execPath, ['bench/probe.mjs', name, '0', inventory],
    { stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(timeoutMs) })
  const started = JSON.parse(line)
  return {
    ...started,
    stop: async () => {
      lines.close()
      if (child.exitCode === null) {
        const stopped = once(child, 'exit')
        child.kill()
        await stopped
      }
    }
  }
}

/** 启动台架服务本身，端口传 0 取动态端口。 */
export async function startBenchService({ registry, timeoutMs = 2500 } = {}) {
  const portsArg = Object.entries(registry).map(([name, entry]) => name + ':' + entry.port).join(',')
  const child = spawn(process.execPath,
    ['bench/server.mjs', '0', 'data/site.json', 'data/workday.json', 'data/samples.json', portsArg],
    { stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(timeoutMs) })
  const started = JSON.parse(line)
  return {
    ...started,
    stop: async () => {
      lines.close()
      if (child.exitCode === null) {
        const stopped = once(child, 'exit')
        child.kill()
        await stopped
      }
    }
  }
}

export async function call(port, path, body = {}) {
  const response = await fetch('http://127.0.0.1:' + port + path, {
    method: 'POST',
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2500)
  })
  return { status: response.status, ...(await response.json()) }
}

/** 直接与一台台架交换（测试核对“写下去”和“现场实到”）。 */
export async function poke(port, wire, request) {
  const body = JSON.stringify(request)
  const signal = AbortSignal.timeout(2300)
  if (wire === 'http') {
    const response = await fetch('http://127.0.0.1:' + port + '/register', { method: 'POST', body, signal })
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
