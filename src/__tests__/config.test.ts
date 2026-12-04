import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest'
import os from 'node:os'
import path from 'node:path'
import { isValidBrowserUrl, loadConfig, resolveProject } from '../config'

vi.mock('node:fs', () => ({
  default: {
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
  },
}))

import fs from 'node:fs'

const mockExistsSync = vi.mocked(fs.existsSync)
const mockReadFileSync = vi.mocked(fs.readFileSync)

let stderrSpy: MockInstance<typeof process.stderr.write>

beforeEach(() => {
  vi.clearAllMocks()
  stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
})

afterEach(() => {
  stderrSpy.mockRestore()
})

function stderrOutput(): string {
  return stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join('')
}

function mockConfigFile(content: string): void {
  mockExistsSync.mockReturnValue(true)
  mockReadFileSync.mockReturnValue(content)
}

describe('isValidBrowserUrl', () => {
  it('accepts a URL starting with http://', () => {
    expect(isValidBrowserUrl('http://127.0.0.1:9222')).toBe(true)
  })

  it('accepts a URL starting with https://', () => {
    expect(isValidBrowserUrl('https://localhost:9222')).toBe(true)
  })

  it('accepts an uppercase scheme', () => {
    expect(isValidBrowserUrl('HTTP://127.0.0.1:9222')).toBe(true)
  })

  it('rejects a URL with a non-http(s) scheme', () => {
    expect(isValidBrowserUrl('ftp://example.com')).toBe(false)
  })

  it('rejects a javascript: URL', () => {
    expect(isValidBrowserUrl('javascript:alert(1)')).toBe(false)
  })

  it('rejects an empty string', () => {
    expect(isValidBrowserUrl('')).toBe(false)
  })

  it('rejects a string without a protocol', () => {
    expect(isValidBrowserUrl('not-a-url')).toBe(false)
  })
})

describe('loadConfig', () => {
  it('returns an empty config when the file does not exist', () => {
    mockExistsSync.mockReturnValue(false)

    const config = loadConfig('/tmp/nonexistent.json')

    expect(config).toEqual({ projects: {} })
    expect(mockExistsSync).toHaveBeenCalledWith('/tmp/nonexistent.json')
    expect(stderrOutput()).toBe('')
  })

  it('checks the default config path when no path is given', () => {
    mockExistsSync.mockReturnValue(false)

    loadConfig()

    expect(mockExistsSync).toHaveBeenCalledWith(
      path.join(os.homedir(), '.config', 'chrome-mcp-router', 'config.json')
    )
  })

  it('loads a valid config file', () => {
    mockConfigFile(
      JSON.stringify({
        projects: {
          myProject: { browserUrl: 'http://127.0.0.1:9222' },
        },
      })
    )

    const config = loadConfig('/tmp/config.json')

    expect(config).toEqual({
      projects: {
        myProject: { browserUrl: 'http://127.0.0.1:9222' },
      },
    })
    expect(stderrOutput()).toBe('')
  })

  it('returns an empty config for invalid JSON', () => {
    mockConfigFile('invalid json{{{')

    const config = loadConfig('/tmp/bad.json')

    expect(config).toEqual({ projects: {} })
    expect(stderrOutput()).toBe(
      '[bridge] Failed to load config file: /tmp/bad.json\n' +
        '[bridge] invalid JSON (file content not shown)\n'
    )
  })

  it('does not echo malformed file content to stderr', () => {
    mockConfigFile('http://u:p@h/?t=s')

    const config = loadConfig('/tmp/secret.json')

    expect(config).toEqual({ projects: {} })
    expect(stderrOutput()).toBe(
      '[bridge] Failed to load config file: /tmp/secret.json\n' +
        '[bridge] invalid JSON (file content not shown)\n'
    )
  })

  it('returns an empty config when reading the file throws', () => {
    mockExistsSync.mockReturnValue(true)
    mockReadFileSync.mockImplementation(() => {
      throw new Error('EACCES')
    })

    const config = loadConfig('/tmp/unreadable.json')

    expect(config).toEqual({ projects: {} })
    expect(stderrOutput()).toBe(
      '[bridge] Failed to load config file: /tmp/unreadable.json\n' +
        '[bridge] Error: EACCES\n'
    )
  })

  it.each([
    ['the root is an array', '[]', 'Config must be a JSON object'],
    ['the root is null', 'null', 'Config must be a JSON object'],
    [
      'the object has no projects',
      JSON.stringify({ notProjects: {} }),
      'Config must have a "projects" object',
    ],
    [
      'projects is an array',
      JSON.stringify({ projects: [] }),
      'Config must have a "projects" object',
    ],
    [
      'projects is null',
      JSON.stringify({ projects: null }),
      'Config must have a "projects" object',
    ],
    [
      'a project is an array',
      JSON.stringify({ projects: { app: [] } }),
      'Project "app" must be an object',
    ],
    [
      'a project is null',
      JSON.stringify({ projects: { app: null } }),
      'Project "app" must be an object',
    ],
    [
      'browserUrl is missing',
      JSON.stringify({ projects: { app: {} } }),
      'Project "app" must have a non-empty string "browserUrl"',
    ],
    [
      'browserUrl is an empty string',
      JSON.stringify({ projects: { app: { browserUrl: '' } } }),
      'Project "app" must have a non-empty string "browserUrl"',
    ],
    [
      'browserUrl is a number',
      JSON.stringify({ projects: { app: { browserUrl: 9222 } } }),
      'Project "app" must have a non-empty string "browserUrl"',
    ],
  ])('returns an empty config when %s', (_name, content, reason) => {
    mockConfigFile(content)

    const config = loadConfig('/tmp/invalid.json')

    expect(config).toEqual({ projects: {} })
    expect(stderrOutput()).toBe(
      '[bridge] Failed to load config file: /tmp/invalid.json\n' +
        `[bridge] Error: ${reason}\n`
    )
  })

  it('rejects the whole file when one project is invalid', () => {
    mockConfigFile(
      JSON.stringify({
        projects: {
          good: { browserUrl: 'http://127.0.0.1:9222' },
          bad: { browserUrl: '' },
        },
      })
    )

    expect(loadConfig('/tmp/mixed.json')).toEqual({ projects: {} })
  })
})

describe('resolveProject', () => {
  const config = JSON.stringify({
    projects: {
      myApp: { browserUrl: 'http://127.0.0.1:9222' },
    },
  })

  it('returns the browserUrl of an existing project', () => {
    mockConfigFile(config)

    expect(resolveProject('myApp', '/tmp/config.json')).toBe(
      'http://127.0.0.1:9222'
    )
  })

  it('returns null for a project that does not exist', () => {
    mockConfigFile(config)

    expect(resolveProject('nonExistent', '/tmp/config.json')).toBeNull()
  })

  it.each(['toString', '__proto__', 'constructor', 'hasOwnProperty'])(
    'returns null for the inherited property name %s',
    (name) => {
      mockConfigFile(config)

      expect(resolveProject(name, '/tmp/config.json')).toBeNull()
    }
  )

  it('returns null when the config file does not exist', () => {
    mockExistsSync.mockReturnValue(false)

    expect(resolveProject('anyProject', '/tmp/missing.json')).toBeNull()
  })

  it('re-reads the config file on each call and returns the updated browserUrl', () => {
    mockExistsSync.mockReturnValue(true)
    mockReadFileSync.mockReturnValueOnce(config)

    expect(resolveProject('myApp', '/tmp/config.json')).toBe(
      'http://127.0.0.1:9222'
    )

    mockReadFileSync.mockReturnValueOnce(
      JSON.stringify({
        projects: {
          myApp: { browserUrl: 'http://127.0.0.1:9333' },
        },
      })
    )

    expect(resolveProject('myApp', '/tmp/config.json')).toBe(
      'http://127.0.0.1:9333'
    )
    expect(mockReadFileSync).toHaveBeenCalledTimes(2)
  })
})
