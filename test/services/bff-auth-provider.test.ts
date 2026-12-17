// The provider and bff-service import each other; loading bff-service first matches how the CLI loads them.
import '../../src/services/affinidi/bff-service.js'
import http from 'http'
import net, { AddressInfo } from 'net'
import os from 'os'
import { expect } from 'chai'
import { CompactEncrypt, generateKeyPair, KeyLike } from 'jose'
import nock from 'nock'
import { BFFAuthProvider, CALLBACK_HOSTS } from '../../src/services/affinidi/auth/bff-auth-provider.js'
import { LoggerAdapter } from '../../src/services/affinidi/logger/logger-adapter.js'
import { credentialsVault } from '../../src/services/credentials-vault.js'
import { config } from '../../src/services/env-config.js'

const OLD_SESSION = 'OLD-SESSION-COOKIE-VALUE'
const NEW_SESSION = 'NEW-SESSION-VALUE'

const listenOnce = (port: number, host: string) =>
  new Promise<number>((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(port, host, () => {
      const { port: bound } = server.address() as AddressInfo
      server.close(() => resolve(bound))
    })
  })

// A port free on both loopback addresses, as the provider binds both.
const getFreePort = async (): Promise<number> => {
  for (let attempt = 0; attempt < 20; attempt++) {
    // eslint-disable-next-line no-await-in-loop
    const port = await listenOnce(0, '127.0.0.1')
    try {
      // eslint-disable-next-line no-await-in-loop
      await listenOnce(port, '::1')
      return port
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') return port
    }
  }

  throw new Error('no port free on both loopback addresses')
}

const canConnect = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port, timeout: 1000 })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => resolve(false))
  })

const occupy = (host: string, port: number) =>
  new Promise<net.Server>((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })

const close = (server: net.Server) => new Promise<void>((resolve) => server.close(() => resolve()))

const callback = (host: string, port: number, query: string) =>
  new Promise<number>((resolve, reject) => {
    http
      .get({ host, port, path: `/callback${query}` }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      })
      .on('error', reject)
  })

const ipv6LoopbackAvailable = () =>
  new Promise<boolean>((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(0, '::1', () => server.close(() => resolve(true)))
  })

const nonLoopbackIPv4 = () =>
  Object.values(os.networkInterfaces())
    .flat()
    .find((address) => address && address.family === 'IPv4' && !address.internal)?.address

// Makes listening on `host` fail with `code`, as the operating system would. Returns a function that undoes it.
const failListenOn = (host: string, code: string) => {
  const original = http.Server.prototype.listen
  http.Server.prototype.listen = function (this: http.Server, ...args: unknown[]) {
    if (args[1] !== host) return original.apply(this, args as Parameters<typeof original>)
    process.nextTick(() => this.emit('error', Object.assign(new Error(code), { code })))
    return this
  } as typeof original
  return () => {
    http.Server.prototype.listen = original
  }
}

// Emits an error on the IPv4 server while the IPv6 one is still being bound.
const failFirstServerWhileBindingSecond = () => {
  const original = http.Server.prototype.listen
  const listened: http.Server[] = []
  http.Server.prototype.listen = function (this: http.Server, ...args: unknown[]) {
    if (args[1] === '127.0.0.1') listened.push(this)
    // Emitted asynchronously, while the IPv6 bind is in progress, as a real accept failure would be.
    if (args[1] === '::1') {
      const first = listened[0]
      process.nextTick(() => first?.emit('error', new Error('accept failed')))
    }

    return original.apply(this, args as Parameters<typeof original>)
  } as typeof original
  return () => {
    http.Server.prototype.listen = original
  }
}

const recordingLogger = (lines: string[]): LoggerAdapter => {
  const record = (message: string) => {
    lines.push(String(message))
  }

  return {
    log: (_level, message) => record(message),
    trace: record,
    debug: record,
    info: record,
    warn: record,
    error: record,
    fatal: record,
  }
}

describe('BFFAuthProvider', () => {
  const defaultRedirectPort = config.redirectPort
  // The stubs below are own properties; deleting them restores the class methods.
  const stubbed = ['getSessionId', 'setSessionId', 'clear'] as const
  let port: number
  let keys: { publicKey: KeyLike; privateKey: KeyLike }
  let logLines: string[]
  let openedUrls: string[]
  let storedSession: string | undefined
  let authUrlRequests: number

  const provider = () =>
    new BFFAuthProvider({
      logger: recordingLogger(logLines),
      openBrowser: async (url) => {
        openedUrls.push(url)
      },
    })

  // Resolves once the browser would be opened, i.e. once the callback servers are listening. The login
  // is wrapped in an object: an async function returning the promise itself would wait for it to settle.
  const startLogin = async () => {
    const login = provider().authenticate(keys)
    login.catch(() => undefined)
    for (let i = 0; i < 100 && openedUrls.length === 0; i++) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    return { login }
  }

  before(async () => {
    keys = await generateKeyPair('RS256')
    nock.disableNetConnect()
    nock.enableNetConnect((host) => host.startsWith('127.0.0.1') || host.startsWith('::1') || host.startsWith('[::1]'))
  })

  after(() => {
    config.redirectPort = defaultRedirectPort
    nock.enableNetConnect()
  })

  beforeEach(async () => {
    port = await getFreePort()
    config.redirectPort = port
    logLines = []
    openedUrls = []
    storedSession = undefined
    authUrlRequests = 0
    credentialsVault.getSessionId = async () => OLD_SESSION
    credentialsVault.setSessionId = async (value: string) => {
      storedSession = value
    }

    credentialsVault.clear = async () => undefined
    nock(config.bffHost)
      .post('/api/auth/url', () => ++authUrlRequests > 0)
      .reply(200, { authUrl: 'https://login.test/auth?state=state-1' })
  })

  afterEach(() => {
    for (const name of stubbed) delete (credentialsVault as Partial<typeof credentialsVault>)[name]
    nock.cleanAll()
  })

  const encryptedNewSession = async () => {
    const encrypted = await new CompactEncrypt(new TextEncoder().encode(NEW_SESSION))
      .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM' })
      .encrypt(keys.publicKey)
    return Buffer.from(encrypted).toString('base64')
  }

  it('stores the session from a completed login', async () => {
    nock(config.bffHost)
      .get('/api/session-id')
      .query({ state: 'state-1' })
      .reply(200, { sessionId: await encryptedNewSession() })

    const { login } = await startLogin()
    expect(await callback('127.0.0.1', port, '')).to.equal(200)

    expect(await login).to.equal(NEW_SESSION)
    expect(storedSession).to.equal(NEW_SESSION)
    expect(logLines.join('\n')).not.to.contain(NEW_SESSION)
  })

  it('listens on the loopback addresses only', async function () {
    const { login } = await startLogin()

    expect(await canConnect('127.0.0.1', port)).to.equal(true)
    if (await ipv6LoopbackAvailable()) {
      expect(await canConnect('::1', port)).to.equal(true)
    }

    const external = nonLoopbackIPv4()
    if (external) {
      expect(await canConnect(external, port), `reachable on ${external}`).to.equal(false)
    }

    await callback('127.0.0.1', port, '?state=error&type=access_denied&description=request_declined')
    let rejected = false
    await login.catch(() => {
      rejected = true
    })
    expect(rejected).to.equal(true)
  })

  for (const host of CALLBACK_HOSTS) {
    it(`refuses to start when the port is taken on ${host}, before asking for a login URL`, async function () {
      if (host === '::1' && !(await ipv6LoopbackAvailable())) this.skip()
      const blocker = await occupy(host, port)
      try {
        let error: Error | undefined
        await provider()
          .authenticate(keys)
          .catch((thrown) => {
            error = thrown
          })

        expect(error?.message).to.contain(`Port [${port}] is unavailable`)
        expect(authUrlRequests).to.equal(0)
        expect(openedUrls).to.be.empty
      } finally {
        await close(blocker)
      }
    })
  }

  it('falls back to IPv4 when the host has no IPv6 loopback', async () => {
    const restore = failListenOn('::1', 'EADDRNOTAVAIL')
    try {
      const { login } = await startLogin()

      expect(openedUrls).to.have.length(1)
      expect(await canConnect('127.0.0.1', port)).to.equal(true)

      await callback('127.0.0.1', port, '?state=error&type=access_denied&description=request_declined')
      await login.catch(() => undefined)
    } finally {
      restore()
    }
  })

  it('explains a port the CLI is not allowed to use, before asking for a login URL', async () => {
    const restore = failListenOn('127.0.0.1', 'EACCES')
    try {
      let error: Error | undefined
      await provider()
        .authenticate(keys)
        .catch((thrown) => {
          error = thrown
        })

      expect(error?.message).to.contain(`not allowed to listen on port [${port}]`)
      expect(authUrlRequests).to.equal(0)
    } finally {
      restore()
    }
  })

  it('reports a listener error raised while the second address is being bound', async () => {
    const restore = failFirstServerWhileBindingSecond()
    let error: Error | undefined
    try {
      await provider()
        .authenticate(keys)
        .catch((thrown) => {
          error = thrown
        })
    } finally {
      restore()
    }

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(error?.message).to.equal('accept failed')
    expect(await canConnect('127.0.0.1', port)).to.equal(false)
  })

  it('times out and releases the port when no callback arrives', async () => {
    const defaultTimeout = config.redirectTimeoutMs
    config.redirectTimeoutMs = 200
    try {
      let error: Error | undefined
      const { login } = await startLogin()
      await login.catch((thrown) => {
        error = thrown
      })
      await new Promise((resolve) => setTimeout(resolve, 50))

      expect(error?.message).to.contain('Authentication timeout')
      expect(await canConnect('127.0.0.1', port)).to.equal(false)
    } finally {
      config.redirectTimeoutMs = defaultTimeout
    }
  })

  it('releases the port when the login URL request fails', async () => {
    nock.cleanAll()
    nock(config.bffHost).post('/api/auth/url').reply(400, {})

    let rejected = false
    await provider()
      .authenticate(keys)
      .catch(() => {
        rejected = true
      })
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(rejected).to.equal(true)
    expect(await canConnect('127.0.0.1', port)).to.equal(false)
  })

  it('ignores a second callback while the first one is completing the login', async () => {
    nock(config.bffHost)
      .get('/api/session-id')
      .query({ state: 'state-1' })
      .delay(300)
      .reply(200, { sessionId: await encryptedNewSession() })

    const { login } = await startLogin()
    const first = callback('127.0.0.1', port, '')
    await new Promise((resolve) => setTimeout(resolve, 50))
    const second = await callback('127.0.0.1', port, '?state=error&type=access_denied&description=request_declined')

    expect(second).to.equal(409)
    expect(await first).to.equal(200)
    expect(await login).to.equal(NEW_SESSION)
  })

  // A regression guard: the failure reaches the provider as a CLIError without request headers today, and the
  // provider now logs only the message, so a future error object carrying headers cannot print the cookie either.
  it('logs no session cookie when collecting the session fails', async () => {
    nock(config.bffHost).get('/api/session-id').query(true).reply(500, {})

    const { login } = await startLogin()
    await callback('127.0.0.1', port, '')

    let rejected = false
    await login.catch(() => {
      rejected = true
    })
    expect(rejected).to.equal(true)
    expect(logLines.join('\n')).not.to.contain(OLD_SESSION)
  })
})
