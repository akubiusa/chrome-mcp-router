import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { Bridge, parseJsonRpcMessage } from '../bridge'
import { resolveProject } from '../config'

// Read before any test mocks fs; the pinned version lives only in package.json.
const pinnedVersion = (
  JSON.parse(fs.readFileSync('package.json', 'utf8')) as {
    dependencies: Record<string, string>
  }
).dependencies['chrome-devtools-mcp']

interface FakeStdin {
  writable: boolean
  written: string[]
  write: (chunk: string) => boolean
  on: () => void
}

interface FakeChild {
  stdin: FakeStdin
  stdout: object
  emit: (event: string, ...args: unknown[]) => boolean
  kill: (signal?: string) => boolean
}

interface FakeReadline {
  emit: (event: string, ...args: unknown[]) => boolean
  close: () => void
}

interface FakeMonitor extends EventTarget {
  isConnected: boolean
  stop: ReturnType<typeof vi.fn>
  updateBrowserUrl: ReturnType<typeof vi.fn>
}

const h = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const spawned: FakeChild[] = []
  const readlines = new Map<object, FakeReadline>()
  const state: { monitor: FakeMonitor | null } = { monitor: null }
  return { EventEmitter, spawned, readlines, state }
})

vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    const child = new h.EventEmitter() as unknown as FakeChild
    const written: string[] = []
    child.stdin = {
      writable: true,
      written,
      write: (chunk: string) => {
        written.push(chunk)
        return true
      },
      on: vi.fn(),
    }
    child.stdout = {}
    child.kill = () => {
      child.emit('exit', 0)
      return true
    }
    queueMicrotask(() => child.emit('spawn'))
    h.spawned.push(child)
    return child
  }),
}))

vi.mock('node:readline', () => ({
  createInterface: ({ input }: { input: object }) => {
    const rl = new h.EventEmitter() as unknown as FakeReadline
    rl.close = vi.fn()
    h.readlines.set(input, rl)
    return rl
  },
}))

vi.mock('../config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config')>()),
  resolveProject: vi.fn(),
}))

vi.mock('../health-monitor', () => ({
  HealthMonitor: class extends EventTarget {
    isConnected = false
    constructor() {
      super()
      h.state.monitor = this
    }
    start = vi.fn()
    stop = vi.fn()
    updateBrowserUrl = vi.fn()
  },
}))

const CHILD_EXITED_MESSAGE =
  'chrome-devtools-mcp exited before responding. The request was not retried because it may already have had side effects.'
const CHROME_UNAVAILABLE_MESSAGE =
  'Chrome is not connected. Waiting for Chrome to restart.'

let bridge: Bridge
let stdoutLines: string[]
let stdoutSpy: MockInstance<typeof process.stdout.write>
let stderrSpy: MockInstance<typeof process.stderr.write>

function monitor(): FakeMonitor {
  if (!h.state.monitor) throw new Error('HealthMonitor was not constructed')
  return h.state.monitor
}

function readlineFor(input: object): FakeReadline {
  const rl = h.readlines.get(input)
  if (!rl) throw new Error('No readline interface for the given input')
  return rl
}

function clientSends(message: object): void {
  readlineFor(process.stdin).emit('line', JSON.stringify(message))
}

function childSays(child: FakeChild, message: object): void {
  readlineFor(child.stdout).emit('line', JSON.stringify(message))
}

function toClient(): unknown[] {
  return stdoutLines.map((line) => JSON.parse(line) as unknown)
}

function toChild(child: FakeChild): unknown[] {
  return child.stdin.written.map((line) => JSON.parse(line) as unknown)
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}

const initRequest = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {},
}
const initResult = { jsonrpc: '2.0', id: 1, result: { capabilities: {} } }
const initError = {
  jsonrpc: '2.0',
  id: 1,
  error: { code: -32_603, message: 'init failed' },
}
const initializedNotification = {
  jsonrpc: '2.0',
  method: 'notifications/initialized',
}

/** Starts a bridge whose first child is alive and Chrome is up. */
function startWithLiveChild(): FakeChild {
  bridge.start()
  monitor().isConnected = true
  h.spawned[0].emit('spawn')
  return h.spawned[0]
}

/** Starts a bridge and loses the first child while Chrome is unreachable. */
function startWithoutChild(): void {
  bridge.start()
  h.spawned[0].emit('exit', 1)
}

/** Completes a normal handshake against the live first child. */
function completeHandshake(child: FakeChild): void {
  clientSends(initRequest)
  childSays(child, initResult)
  clientSends(initializedNotification)
}

function restartChildWhileChromeIsUp(): void {
  monitor().dispatchEvent(new Event('reconnected'))
}

function chromeBecomesAvailable(): void {
  monitor().isConnected = true
  monitor().dispatchEvent(new Event('connected'))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(resolveProject).mockReset()
  h.spawned.length = 0
  h.readlines.clear()
  h.state.monitor = null
  stdoutLines = []
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string
  ) => {
    stdoutLines.push(...chunk.split('\n').filter(Boolean))
    return true
  }) as never)
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  bridge = new Bridge({
    browserUrl: 'http://127.0.0.1:9222',
    passthroughArgs: [],
  })
})

afterEach(async () => {
  bridge.stop()
  await flush()
  process.stdin.removeAllListeners('end')
  stdoutSpy.mockRestore()
  stderrSpy.mockRestore()
  vi.useRealTimers()
})

describe('Child dependency compatibility', () => {
  it('rejects an unexpected child version before spawning', () => {
    vi.mocked(spawn).mockClear()
    // Only fake the child's metadata; the bridge also reads its own package.json.
    const realRead = fs.readFileSync.bind(fs) as (...args: unknown[]) => unknown
    const read = vi
      .spyOn(fs, 'readFileSync')
      .mockImplementation(((...args: unknown[]) =>
        String(args[0]).includes('chrome-devtools-mcp')
          ? JSON.stringify({ version: '0.0.0', bin: {} })
          : realRead(...args)) as typeof fs.readFileSync)
    try {
      expect(() => {
        bridge.start()
      }).toThrow(`expected version ${pinnedVersion}`)
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
    }
  })
})

describe('Bridge diagnostics redaction', () => {
  it('does not log credentials, query values, or argument values but spawns with the real ones', () => {
    const secretBridge = new Bridge({
      browserUrl: 'http://u:p@h:1/?t=s',
      passthroughArgs: ['--k=v'],
    })
    vi.mocked(spawn).mockClear()
    try {
      secretBridge.start()

      const output = stderrSpy.mock.calls
        .map(([chunk]) => String(chunk))
        .join('')
      expect(output).toContain('--browserUrl=http://***:***@h:1/?t=*** --k=***')
      for (const secret of ['u:p', 't=s', 'k=v']) {
        expect(output).not.toContain(secret)
      }
      expect(vi.mocked(spawn).mock.calls[0][0]).toBe(process.execPath)
      expect(output).toContain(`chrome-devtools-mcp ${pinnedVersion}`)
      expect(vi.mocked(spawn).mock.calls[0][1]).toEqual([
        expect.stringContaining('chrome-devtools-mcp.js'),
        '--browserUrl=http://u:p@h:1/?t=s',
        '--k=v',
      ])
    } finally {
      secretBridge.stop()
    }
  })
})

describe('Bridge lifecycle: initialize response', () => {
  it('forwards the replayed initialize response when the client never received one', async () => {
    startWithoutChild()
    clientSends(initRequest)
    chromeBecomesAvailable()
    childSays(h.spawned[1], initResult)
    await flush()
    clientSends(initializedNotification)

    expect(toClient()).toEqual([initResult])
    expect(toChild(h.spawned[1])).toEqual([
      initRequest,
      initializedNotification,
    ])
  })

  it('suppresses the replayed initialize response and replays notifications/initialized after a restart', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)
    restartChildWhileChromeIsUp()
    await flush()
    childSays(h.spawned[1], initResult)
    await flush()

    expect(toClient()).toEqual([initResult])
    expect(toChild(h.spawned[1])).toEqual([
      initRequest,
      initializedNotification,
    ])
  })

  it('suppresses a replayed initialize error already answered and skips notifications/initialized', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)
    restartChildWhileChromeIsUp()
    await flush()
    childSays(h.spawned[1], initError)
    await flush()

    expect(toClient()).toEqual([initResult])
    expect(toChild(h.spawned[1])).toEqual([initRequest])
  })

  it('forwards a replayed initialize error when the client never received a response', async () => {
    startWithoutChild()
    clientSends(initRequest)
    chromeBecomesAvailable()
    childSays(h.spawned[1], initError)
    await flush()

    expect(toClient()).toEqual([initError])
  })

  it('skips notifications/initialized when the replayed initialize times out', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)
    restartChildWhileChromeIsUp()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(toClient()).toEqual([initResult])
    expect(toChild(h.spawned[1])).toEqual([initRequest])
  })

  it('forwards a late initialize response exactly once after a replay timeout', async () => {
    startWithoutChild()
    clientSends(initRequest)
    chromeBecomesAvailable()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(toClient()).toEqual([])

    childSays(h.spawned[1], initResult)

    expect(toClient()).toEqual([initResult])
  })

  it('writes an initialize that arrives during a reconnect to the new child once', async () => {
    startWithLiveChild()
    restartChildWhileChromeIsUp()
    clientSends(initRequest)
    await flush()
    childSays(h.spawned[1], initResult)
    await flush()

    expect(toChild(h.spawned[1])).toEqual([initRequest])
    expect(toClient()).toEqual([initResult])
  })
})

const toolCall = (id: number): object => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: {},
})

describe('Bridge lifecycle: in-flight requests', () => {
  const disconnected = (id: number): object => ({
    jsonrpc: '2.0',
    id,
    error: { code: -32_000, message: CHILD_EXITED_MESSAGE },
  })

  it('answers an unanswered request with an error when the child exits and does not retry it', async () => {
    const child = startWithLiveChild()
    completeHandshake(child)
    stdoutLines.length = 0
    clientSends(toolCall(42))
    monitor().isConnected = false

    child.emit('exit', 1)
    await flush()

    expect(toClient()).toEqual([disconnected(42)])
    expect(h.spawned).toHaveLength(1)
  })

  it('does not answer a request that already received a response', () => {
    const child = startWithLiveChild()
    completeHandshake(child)
    stdoutLines.length = 0
    clientSends(toolCall(42))
    clientSends(toolCall(43))
    childSays(child, { jsonrpc: '2.0', id: 43, result: {} })
    monitor().isConnected = false

    child.emit('exit', 1)

    expect(toClient()).toEqual([
      { jsonrpc: '2.0', id: 43, result: {} },
      disconnected(42),
    ])
  })

  it('does not answer notifications when the child exits', () => {
    const child = startWithLiveChild()
    completeHandshake(child)
    stdoutLines.length = 0
    clientSends({ jsonrpc: '2.0', method: 'notifications/cancelled' })
    monitor().isConnected = false

    child.emit('exit', 1)

    expect(toClient()).toEqual([])
  })

  it('tracks requests drained from the pending queue against the new child', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)
    stdoutLines.length = 0
    restartChildWhileChromeIsUp()
    clientSends(toolCall(7))
    await flush()
    childSays(h.spawned[1], initResult)
    await flush()
    expect(toChild(h.spawned[1])).toContainEqual(toolCall(7))
    monitor().isConnected = false

    h.spawned[1].emit('exit', 1)

    expect(toClient()).toEqual([disconnected(7)])
  })
})

describe('Bridge lifecycle: child generations', () => {
  it('recovers on the next recovery tick after a spawn error without exit', async () => {
    bridge.start()
    const failed = h.spawned[0]
    monitor().isConnected = true
    clientSends(initRequest)
    clientSends({ jsonrpc: '2.0', id: 7, method: 'tools/list' })

    failed.emit('error', new Error('spawn npx ENOENT'))

    expect(readlineFor(failed.stdout).close).toHaveBeenCalledOnce()
    expect(toClient()).toEqual([
      {
        jsonrpc: '2.0',
        id: 7,
        error: { code: -32_000, message: CHILD_EXITED_MESSAGE },
      },
    ])
    await vi.advanceTimersByTimeAsync(4999)
    expect(h.spawned).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.spawned).toHaveLength(2)
    failed.emit('exit', 1)
    childSays(failed, initResult)
    await flush()
    expect(toClient()).not.toContainEqual(initResult)
    childSays(h.spawned[1], initResult)
    await flush()
    expect(toClient()).toContainEqual(initResult)
  })

  it('does not restart a child that is still waiting to spawn', async () => {
    bridge.start()
    chromeBecomesAvailable()
    await flush()
    expect(h.spawned).toHaveLength(1)
  })

  it('bounds retries after repeated spawn errors and releases the replay wait', async () => {
    startWithoutChild()
    clientSends(initRequest)
    chromeBecomesAvailable()
    clientSends({ jsonrpc: '2.0', id: 8, method: 'tools/list' })
    h.spawned[1].emit('error', new Error('spawn npx EACCES'))
    await flush()
    expect(toClient()).toEqual([
      {
        jsonrpc: '2.0',
        id: 8,
        error: { code: -32_000, message: CHROME_UNAVAILABLE_MESSAGE },
      },
    ])
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.spawned).toHaveLength(3)
    h.spawned[2].emit('error', new Error('spawn npx ENOENT'))
    await flush()
    await vi.advanceTimersByTimeAsync(4999)
    expect(h.spawned).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.spawned).toHaveLength(4)
  })

  it('ignores stale exit, error and output events while the replacement awaits initialize', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)
    restartChildWhileChromeIsUp()
    await flush()
    const replacement = h.spawned[1]
    clientSends({ jsonrpc: '2.0', id: 9, method: 'tools/list' })
    first.emit('exit', 1)
    first.emit('error', new Error('late error'))
    childSays(first, initResult)
    childSays(first, { jsonrpc: '2.0', id: 9, result: 'stale' })
    await flush()
    expect(toChild(replacement)).toEqual([initRequest])
    expect(toClient()).toEqual([initResult])

    childSays(replacement, initResult)
    await flush()
    expect(toChild(replacement)).toEqual([
      initRequest,
      initializedNotification,
      { jsonrpc: '2.0', id: 9, method: 'tools/list' },
    ])
    expect(h.spawned).toHaveLength(2)
    clientSends({ jsonrpc: '2.0', id: 10, method: 'tools/list' })
    expect(toChild(replacement)).toContainEqual({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/list',
    })
  })

  it('keeps replacement requests in flight when a stale child answers the same id', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)
    restartChildWhileChromeIsUp()
    await flush()
    const replacement = h.spawned[1]
    childSays(replacement, initResult)
    await flush()
    stdoutLines.length = 0
    clientSends({ jsonrpc: '2.0', id: 42, method: 'tools/list' })
    childSays(first, { jsonrpc: '2.0', id: 42, result: {} })
    monitor().isConnected = false
    replacement.emit('exit', 1)
    expect(toClient()).toEqual([
      {
        jsonrpc: '2.0',
        id: 42,
        error: { code: -32_000, message: CHILD_EXITED_MESSAGE },
      },
    ])
  })

  it('escalates SIGTERM to SIGKILL and waits for exit before spawning', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)
    first.kill = vi.fn(() => true)
    restartChildWhileChromeIsUp()
    expect(first.kill).toHaveBeenCalledWith('SIGTERM')
    await vi.advanceTimersByTimeAsync(5000)
    expect(first.kill).toHaveBeenCalledWith('SIGKILL')
    expect(h.spawned).toHaveLength(1)
    first.emit('exit', null, 'SIGKILL')
    await flush()
    expect(h.spawned).toHaveLength(2)
    expect(readlineFor(first.stdout).close).toHaveBeenCalledOnce()
    childSays(h.spawned[1], initResult)
    await flush()
  })

  it('retains ownership when neither signal confirms exit', async () => {
    const first = startWithLiveChild()
    first.kill = vi.fn(() => false)
    restartChildWhileChromeIsUp()
    clientSends({ jsonrpc: '2.0', id: 12, method: 'tools/list' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(toClient()).toEqual([
      {
        jsonrpc: '2.0',
        id: 12,
        error: { code: -32_000, message: CHROME_UNAVAILABLE_MESSAGE },
      },
    ])
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.spawned).toHaveLength(1)
    first.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.spawned).toHaveLength(2)
  })

  it('does not treat a kill error as proof of exit', async () => {
    const first = startWithLiveChild()
    first.kill = vi.fn(() => {
      first.emit('error', new Error('kill EPERM'))
      return false
    })
    restartChildWhileChromeIsUp()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.spawned).toHaveLength(1)
    expect(first.kill).toHaveBeenCalledWith('SIGKILL')
    first.emit('exit', 1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(h.spawned).toHaveLength(2)
  })

  it('cancels reconnect when stopped while waiting for the old child', async () => {
    const first = startWithLiveChild()
    first.kill = vi.fn(() => true)
    restartChildWhileChromeIsUp()
    bridge.stop()
    first.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.spawned).toHaveLength(1)
  })

  it('releases initialize replay on stop without draining work into the stopping child', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)
    restartChildWhileChromeIsUp()
    await flush()
    const replacement = h.spawned[1]
    replacement.kill = vi.fn(() => true)
    clientSends({ jsonrpc: '2.0', id: 11, method: 'tools/list' })
    bridge.stop()
    await flush()
    expect(toChild(replacement)).toEqual([initRequest])
    replacement.emit('exit', 0)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.spawned).toHaveLength(2)
  })
})

describe('Bridge lifecycle: Chrome unavailable', () => {
  const unavailable = (id: number): object => ({
    jsonrpc: '2.0',
    id,
    error: { code: -32_000, message: CHROME_UNAVAILABLE_MESSAGE },
  })

  it('answers a request with an error but not initialize or notifications when no child is running', () => {
    startWithoutChild()

    clientSends({ jsonrpc: '2.0', id: 5, method: 'tools/list' })
    clientSends(initRequest)
    clientSends({ jsonrpc: '2.0', method: 'notifications/cancelled' })

    expect(toClient()).toEqual([unavailable(5)])
  })

  it('evicts the oldest queued request with an error once 500 messages are queued', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)
    stdoutLines.length = 0
    restartChildWhileChromeIsUp()

    for (let id = 1; id <= 501; id++) {
      clientSends(toolCall(id))
    }

    expect(toClient()).toEqual([unavailable(1)])
    await flush()
    childSays(h.spawned[1], initResult)
    await flush()
    expect(toChild(h.spawned[1])).toEqual([
      initRequest,
      initializedNotification,
      ...Array.from({ length: 500 }, (_, index) => toolCall(index + 2)),
    ])
  })

  it.each([
    ['a notification', JSON.stringify(initializedNotification)],
    ['a line that is not JSON', 'not json'],
    ['an initialize request', JSON.stringify(initRequest)],
  ])('does not answer an evicted oldest message that is %s', (_name, line) => {
    const first = startWithLiveChild()
    completeHandshake(first)
    stdoutLines.length = 0
    restartChildWhileChromeIsUp()

    readlineFor(process.stdin).emit('line', line)
    for (let id = 2; id <= 501; id++) {
      clientSends(toolCall(id))
    }

    expect(toClient()).toEqual([])
  })
})

describe('Bridge --project re-resolution', () => {
  const initialUrl = 'http://127.0.0.1:9222'
  const changedUrl = 'http://127.0.0.1:9333'
  const keepingLine = `Keeping current browserUrl: ${initialUrl}/\n`

  function startProjectBridge(browserUrl = initialUrl): FakeChild {
    bridge = new Bridge({
      browserUrl,
      projectName: 'app',
      passthroughArgs: [],
    })
    vi.mocked(spawn).mockClear()
    return startWithLiveChild()
  }

  function stderrOutput(): string {
    return stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join('')
  }

  it('does nothing while the resolved URL is unchanged', async () => {
    startProjectBridge()
    vi.mocked(resolveProject).mockReturnValue(initialUrl)

    await vi.advanceTimersByTimeAsync(5000)

    expect(resolveProject).toHaveBeenCalledWith('app')
    expect(monitor().updateBrowserUrl).not.toHaveBeenCalled()
    expect(h.spawned).toHaveLength(1)
  })

  it('switches the monitor to a changed URL and restarts the child with it', async () => {
    startProjectBridge()
    vi.mocked(resolveProject).mockReturnValue(changedUrl)

    await vi.advanceTimersByTimeAsync(5000)

    expect(monitor().updateBrowserUrl).toHaveBeenCalledExactlyOnceWith(
      changedUrl
    )
    expect(h.spawned).toHaveLength(2)
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[1]).toEqual([
      expect.stringContaining('chrome-devtools-mcp.js'),
      `--browserUrl=${changedUrl}`,
    ])
  })

  it('keeps the current URL when the project is no longer in the config', async () => {
    startProjectBridge()
    vi.mocked(resolveProject).mockReturnValue(null)

    await vi.advanceTimersByTimeAsync(5000)

    expect(monitor().updateBrowserUrl).not.toHaveBeenCalled()
    expect(h.spawned).toHaveLength(1)
    expect(stderrOutput()).toContain(
      `[bridge] Project "app" no longer found in config. ${keepingLine}`
    )
  })

  it('keeps the current URL when the resolved URL is invalid without logging it', async () => {
    startProjectBridge()
    vi.mocked(resolveProject).mockReturnValue('ftp://u:p@h:1/?t=s')

    await vi.advanceTimersByTimeAsync(5000)

    expect(monitor().updateBrowserUrl).not.toHaveBeenCalled()
    expect(h.spawned).toHaveLength(1)
    expect(stderrOutput()).toContain(
      `[bridge] Resolved browserUrl for project "app" is invalid: [invalid URL]. ${keepingLine}`
    )
    expect(stderrOutput()).not.toContain('u:p')
  })

  it('does not log credentials of the old or new URL when it changes', async () => {
    startProjectBridge('http://u:p@h:1/?t=s')
    vi.mocked(resolveProject).mockReturnValue('http://u2:p2@h:2/?t=s2')

    await vi.advanceTimersByTimeAsync(5000)

    const output = stderrOutput()
    expect(output).toContain(
      '[bridge] browserUrl changed for project "app": http://***:***@h:1/?t=*** -> http://***:***@h:2/?t=***. Restarting child process\n'
    )
    for (const secret of ['u:p', 'u2:p2', 't=s']) {
      expect(output).not.toContain(secret)
    }
  })
})

describe('Bridge lifecycle: stdin and child exit', () => {
  it('stops the bridge and calls onExit once when stdin closes', () => {
    const onExit = vi.fn()
    bridge = new Bridge({
      browserUrl: 'http://127.0.0.1:9222',
      passthroughArgs: [],
      onExit,
    })
    const child = startWithLiveChild()
    const kill = vi.spyOn(child, 'kill')

    process.stdin.emit('end')

    expect(readlineFor(process.stdin).close).toHaveBeenCalledOnce()
    expect(monitor().stop).toHaveBeenCalledOnce()
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
    expect(onExit).toHaveBeenCalledOnce()
  })

  it('restarts the child and replays the handshake when it exits while Chrome is up', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)

    first.emit('exit', 1)
    await flush()

    expect(h.spawned).toHaveLength(2)
    expect(toChild(h.spawned[1])).toEqual([initRequest])
    childSays(h.spawned[1], initResult)
    await flush()
    expect(toChild(h.spawned[1])).toEqual([
      initRequest,
      initializedNotification,
    ])
    expect(toClient()).toEqual([initResult])
  })

  it('does not restart the child when it exits after stop()', async () => {
    const first = startWithLiveChild()
    completeHandshake(first)

    bridge.stop()
    await vi.advanceTimersByTimeAsync(20_000)

    expect(h.spawned).toHaveLength(1)
  })
})

describe('Bridge child output forwarding', () => {
  it('forwards notifications and non-JSON lines from the child unchanged', () => {
    const child = startWithLiveChild()
    completeHandshake(child)
    stdoutLines.length = 0
    const notification = JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'info' },
    })

    readlineFor(child.stdout).emit('line', notification)
    clientSends(toolCall(3))
    readlineFor(child.stdout).emit('line', 'not json')

    expect(stdoutLines).toEqual([notification, 'not json'])
  })
})

describe('parseJsonRpcMessage', () => {
  it.each([
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: {} },
    { jsonrpc: '2.0', id: 'request-1', method: 'tools/list' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 1, result: null },
    {
      jsonrpc: '2.0',
      id: 'request-1',
      error: { code: -32_000, message: 'Disconnected' },
    },
  ])('returns the original message for %j', (message) => {
    expect(parseJsonRpcMessage(message)).toBe(message)
  })

  it.each([
    { jsonrpc: '2.0', id: 0 },
    { jsonrpc: '2.0', id: '' },
    { jsonrpc: '2.0', method: '' },
    { jsonrpc: '2.0', id: 1, method: false },
    { jsonrpc: '2.0', id: null, method: 'initialize' },
    { jsonrpc: '2.0', id: false, method: 'initialize' },
    { jsonrpc: '2.0', method: 'tools/list', params: false },
    { jsonrpc: '2.0', id: 1, result: true, error: false },
    { jsonrpc: '2.0', id: 1, error: 'unchecked' },
  ])(
    'accepts %j under the shallow check without validating other fields',
    (message) => {
      expect(parseJsonRpcMessage(message)).toBe(message)
    }
  )

  it.each([
    null,
    true,
    1,
    'message',
    [],
    [{ jsonrpc: '2.0', id: 1 }],
    {},
    { id: 1, method: 'initialize' },
    { jsonrpc: '1.0', id: 1, method: 'initialize' },
    { jsonrpc: 2, id: 1, method: 'initialize' },
    { jsonrpc: '2.0' },
    { jsonrpc: '2.0', id: null },
    { jsonrpc: '2.0', id: false },
    { jsonrpc: '2.0', id: {} },
    { jsonrpc: '2.0', method: 1 },
    { jsonrpc: '2.0', method: null },
    { jsonrpc: '2.0', method: {} },
    { jsonrpc: '2.0', id: false, method: 1 },
  ])('rejects %j when the envelope check fails', (message) => {
    expect(parseJsonRpcMessage(message)).toBeNull()
  })
})
