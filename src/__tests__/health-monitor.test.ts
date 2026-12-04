import {
  describe,
  expect,
  it,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest'
import http from 'node:http'
import https from 'node:https'
import { HealthMonitor } from '../health-monitor'

vi.mock('node:http', () => ({
  default: {
    get: vi.fn(),
  },
}))

vi.mock('node:https', () => ({
  default: {
    get: vi.fn(),
  },
}))

const mockHttpGet = vi.mocked(http.get)
const mockHttpsGet = vi.mocked(https.get)

let stderrSpy: MockInstance<typeof process.stderr.write>
let monitor: HealthMonitor | undefined

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(() => {
  monitor?.stop()
  monitor = undefined
  vi.useRealTimers()
  stderrSpy.mockRestore()
})

function createMonitor(
  browserUrl: string,
  pollIntervalMs?: number
): HealthMonitor {
  monitor = new HealthMonitor(browserUrl, pollIntervalMs)
  return monitor
}

function mockResponse(
  get: typeof mockHttpGet,
  statusCode: number
): ReturnType<typeof vi.fn> {
  const resume = vi.fn()
  const res = {
    statusCode,
    resume,
  } as unknown as http.IncomingMessage
  get.mockImplementation((_url, _opts, callback) => {
    callback?.(res)
    const req = {
      on: vi.fn(),
      destroy: vi.fn(),
    }
    return req as never
  })
  return resume
}

function mockHttpResponse(statusCode: number): ReturnType<typeof vi.fn> {
  return mockResponse(mockHttpGet, statusCode)
}

function mockHttpError(): void {
  mockHttpGet.mockImplementation(() => {
    const req = {
      on: vi.fn((event: string, handler: () => void) => {
        if (event === 'error') {
          // Fire the error on the next tick
          queueMicrotask(handler)
        }
        return req
      }),
      destroy: vi.fn(),
    }
    return req as never
  })
}

function mockHttpTimeout(): ReturnType<typeof vi.fn> {
  const destroy = vi.fn()
  mockHttpGet.mockImplementation(() => {
    const req = {
      on: vi.fn((event: string, handler: () => void) => {
        if (event === 'timeout') {
          queueMicrotask(handler)
        }
        return req
      }),
      destroy,
    }
    return req as never
  })
  return destroy
}

describe('HealthMonitor', () => {
  it('dispatches connected on the first successful poll', async () => {
    const resume = mockHttpResponse(200)

    const connectedHandler = vi.fn()
    createMonitor('http://127.0.0.1:9222', 1000).addEventListener(
      'connected',
      connectedHandler
    )

    monitor?.start()

    // poll() is async, so flush microtasks
    await vi.advanceTimersByTimeAsync(0)

    expect(connectedHandler).toHaveBeenCalledTimes(1)
    expect(monitor?.isConnected).toBe(true)
    expect(resume).toHaveBeenCalledTimes(1)
  })

  it('requests /json/version with a 2000 ms timeout', async () => {
    mockHttpResponse(200)

    createMonitor('http://127.0.0.1:9222', 1000).start()
    await vi.advanceTimersByTimeAsync(0)

    expect(mockHttpGet).toHaveBeenCalledTimes(1)
    expect(mockHttpGet).toHaveBeenCalledWith(
      'http://127.0.0.1:9222/json/version',
      { timeout: 2000 },
      expect.any(Function)
    )
  })

  it('polls through the https module for an https URL', async () => {
    mockResponse(mockHttpsGet, 200)

    createMonitor('https://localhost:9222', 1000).start()
    await vi.advanceTimersByTimeAsync(0)

    expect(mockHttpsGet).toHaveBeenCalledTimes(1)
    expect(mockHttpsGet).toHaveBeenCalledWith(
      'https://localhost:9222/json/version',
      { timeout: 2000 },
      expect.any(Function)
    )
    expect(mockHttpGet).not.toHaveBeenCalled()
    expect(monitor?.isConnected).toBe(true)
  })

  it('polls through the http module for an http URL', async () => {
    mockHttpResponse(200)

    createMonitor('http://127.0.0.1:9222', 1000).start()
    await vi.advanceTimersByTimeAsync(0)

    expect(mockHttpGet).toHaveBeenCalledTimes(1)
    expect(mockHttpsGet).not.toHaveBeenCalled()
  })

  it('dispatches disconnected when the connection is lost', async () => {
    mockHttpResponse(200)

    const disconnectedHandler = vi.fn()
    createMonitor('http://127.0.0.1:9222', 1000).addEventListener(
      'disconnected',
      disconnectedHandler
    )

    monitor?.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(monitor?.isConnected).toBe(true)

    mockHttpError()
    await vi.advanceTimersByTimeAsync(1000)

    expect(disconnectedHandler).toHaveBeenCalledTimes(1)
    expect(monitor?.isConnected).toBe(false)
  })

  it('treats a request timeout as a connection failure and destroys the request', async () => {
    mockHttpResponse(200)

    const disconnectedHandler = vi.fn()
    createMonitor('http://127.0.0.1:9222', 1000).addEventListener(
      'disconnected',
      disconnectedHandler
    )

    monitor?.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(monitor?.isConnected).toBe(true)

    const destroy = mockHttpTimeout()
    await vi.advanceTimersByTimeAsync(1000)

    expect(destroy).toHaveBeenCalledTimes(1)
    expect(disconnectedHandler).toHaveBeenCalledTimes(1)
    expect(monitor?.isConnected).toBe(false)
  })

  it('stays disconnected without issuing a request for an unparsable URL', async () => {
    const connectedHandler = vi.fn()
    createMonitor('not a url', 1000).addEventListener(
      'connected',
      connectedHandler
    )

    monitor?.start()
    await vi.advanceTimersByTimeAsync(1000)

    expect(mockHttpGet).not.toHaveBeenCalled()
    expect(mockHttpsGet).not.toHaveBeenCalled()
    expect(connectedHandler).not.toHaveBeenCalled()
    expect(monitor?.isConnected).toBe(false)
  })

  it('dispatches reconnected, not connected, after a reconnect', async () => {
    mockHttpResponse(200)

    const connectedHandler = vi.fn()
    const reconnectedHandler = vi.fn()
    createMonitor('http://127.0.0.1:9222', 1000)
    monitor?.addEventListener('connected', connectedHandler)
    monitor?.addEventListener('reconnected', reconnectedHandler)

    monitor?.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(connectedHandler).toHaveBeenCalledTimes(1)

    mockHttpError()
    await vi.advanceTimersByTimeAsync(1000)

    expect(monitor?.isConnected).toBe(false)

    mockHttpResponse(200)
    await vi.advanceTimersByTimeAsync(1000)

    expect(reconnectedHandler).toHaveBeenCalledTimes(1)
    expect(connectedHandler).toHaveBeenCalledTimes(1)
    expect(monitor?.isConnected).toBe(true)
  })

  it('polls the new URL after updateBrowserUrl()', async () => {
    mockHttpResponse(200)

    createMonitor('http://127.0.0.1:9222', 1000).start()
    await vi.advanceTimersByTimeAsync(0)

    expect(mockHttpGet).toHaveBeenLastCalledWith(
      'http://127.0.0.1:9222/json/version',
      { timeout: 2000 },
      expect.any(Function)
    )

    monitor?.updateBrowserUrl('http://127.0.0.1:9333')
    mockHttpGet.mockClear()
    mockHttpResponse(200)
    await vi.advanceTimersByTimeAsync(1000)

    expect(mockHttpGet).toHaveBeenLastCalledWith(
      'http://127.0.0.1:9333/json/version',
      { timeout: 2000 },
      expect.any(Function)
    )
  })

  it('stops polling on stop()', async () => {
    mockHttpResponse(200)

    createMonitor('http://127.0.0.1:9222', 1000).start()
    await vi.advanceTimersByTimeAsync(0)

    monitor?.stop()

    mockHttpGet.mockClear()
    await vi.advanceTimersByTimeAsync(5000)

    expect(mockHttpGet).not.toHaveBeenCalled()
  })

  it('treats HTTP 500 as a connection failure', async () => {
    mockHttpResponse(500)

    const connectedHandler = vi.fn()
    createMonitor('http://127.0.0.1:9222', 1000).addEventListener(
      'connected',
      connectedHandler
    )

    monitor?.start()
    await vi.advanceTimersByTimeAsync(0)

    expect(connectedHandler).not.toHaveBeenCalled()
    expect(monitor?.isConnected).toBe(false)
  })

  it('does not dispatch connected again while already connected', async () => {
    mockHttpResponse(200)

    const connectedHandler = vi.fn()
    createMonitor('http://127.0.0.1:9222', 1000).addEventListener(
      'connected',
      connectedHandler
    )

    monitor?.start()
    await vi.advanceTimersByTimeAsync(0)

    await vi.advanceTimersByTimeAsync(1000)

    expect(connectedHandler).toHaveBeenCalledTimes(1)
  })

  it('polls immediately on start() and then once per interval', async () => {
    mockHttpResponse(200)

    createMonitor('http://127.0.0.1:9222', 1000).start()
    await vi.advanceTimersByTimeAsync(0)
    expect(mockHttpGet).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(999)
    expect(mockHttpGet).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(mockHttpGet).toHaveBeenCalledTimes(2)
  })

  it('polls every 3000 ms by default', async () => {
    mockHttpResponse(200)

    createMonitor('http://127.0.0.1:9222').start()
    await vi.advanceTimersByTimeAsync(2999)
    expect(mockHttpGet).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(mockHttpGet).toHaveBeenCalledTimes(2)
  })
})
