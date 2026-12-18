import http from 'http'
import chalk from 'chalk'
import express from 'express'
import helmet from 'helmet'
import { KeyLike } from 'jose'
import open from 'open'
import { authErrorMessage } from './auth-error-message.js'
import { authResultPage } from './auth-result-page.js'
import { AuthProvider, AuthProviderConfig } from './types.js'
import { JWKToPem, decryptSessionIdWithPrivateKey } from '../../../helpers/jwk.js'
import { credentialsVault } from '../../credentials-vault.js'
import { config } from '../../env-config.js'
import { bffService } from '../bff-service.js'
import { LoggerAdapter } from '../logger/logger-adapter.js'

// The callback is reachable only from this machine. Both loopback addresses are bound, so the login
// works whether the browser resolves `localhost` to IPv4 or IPv6.
export const CALLBACK_HOSTS = ['127.0.0.1', '::1'] as const
// Errors that mean the host has no IPv6 loopback; the login then works over IPv4 alone.
const IPV6_UNAVAILABLE = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT'])

const portUnavailableMessage = (port: number) =>
  `\n💥 Port [${port}] is unavailable. Affinidi CLI is currently relying on it.\n` +
  `Please close the process that is using port [${port}] and try again.`

// No process needs to hold the port for this: on Windows, a range reserved by the system has the same effect.
const portNotPermittedMessage = (port: number) =>
  `\n💥 Affinidi CLI is not allowed to listen on port [${port}], which it relies on for login.\n` +
  `On Windows the port may be in a reserved range; check with: netsh interface ipv4 show excludedportrange protocol=tcp`

// The Portal backend's code is 32 random bytes in base64url (43 characters). The range leaves room for a longer
// code later, and keeps anything else out of the request header it is sent in.
const EXCHANGE_CODE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

/**
 * Reads the one-time exchange code from the login callback's query. A missing, empty, repeated or malformed value
 * counts as no code.
 */
export const exchangeCodeFromCallback = (query: express.Request['query']): string | undefined => {
  const value = query.exchange_code
  return typeof value === 'string' && EXCHANGE_CODE_PATTERN.test(value) ? value : undefined
}

export const MISSING_EXCHANGE_CODE_MESSAGE =
  "Login could not be completed because the browser didn't return the expected confirmation. Run 'affinidi start' and finish the login in the browser window it opens."

const listen = (server: http.Server, port: number, host: string) =>
  new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })

export class BFFAuthProvider implements AuthProvider {
  private readonly logger: LoggerAdapter
  private readonly openBrowser: (url: string) => Promise<unknown>

  constructor({ logger, openBrowser = open }: AuthProviderConfig) {
    this.logger = logger
    this.openBrowser = openBrowser
  }

  public async authenticate({
    privateKey,
    publicKey,
    provider,
  }: Parameters<AuthProvider['authenticate']>[0]): Promise<string> {
    const port = config.redirectPort
    const app = express()
    app.use(
      helmet({
        contentSecurityPolicy: {
          directives: {
            scriptSrc: ["'none'"],
          },
        },
      }),
    )
    // A web page can reach a loopback server through DNS rebinding, but its requests then carry the page's own
    // host name. Only requests addressed to the loopback callback are served; others never reach the callback.
    const callbackHosts = new Set([`127.0.0.1:${port}`, `[::1]:${port}`, `localhost:${port}`])
    app.use((req, res, next) => {
      if (callbackHosts.has((req.headers.host ?? '').toLowerCase())) {
        next()
        return
      }

      res.status(403).end()
    })

    // A server error is handled from the moment each server listens, so it never becomes an uncaught exception.
    // Until the login is waiting for its callback, the error is kept and reported once it is.
    let serverError: Error | undefined
    let onServerError = (error: Error) => {
      serverError ??= error
    }

    // Listening first reserves the port, so no other process can take it between a check and the login.
    const servers = await this.startCallbackServers(app, port, (error) => onServerError(error))
    const shutDown = () => servers.forEach((server) => this.shutDownServer(server))

    let login: { authUrl: URL; state: string }
    try {
      login = await this.requestAuthUrl(publicKey, provider)
    } catch (error) {
      shutDown()
      throw error
    }

    const { authUrl, state } = login

    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        shutDown()
        reject(new Error(`Authentication timeout (${config.redirectTimeoutMs / 1000}s) exceeded`))
      }, config.redirectTimeoutMs)

      onServerError = (error) => {
        clearTimeout(timeout)
        shutDown()
        reject(error)
      }

      if (serverError) {
        onServerError(serverError)
        return
      }

      // Only the first callback decides the login; a later one cannot override or abort it.
      let callbackReceived = false
      app.get('/callback', async (req, res) => {
        if (callbackReceived) {
          res.status(409).end()
          return
        }

        callbackReceived = true
        res.type('html')
        if (req.query.state === 'error') {
          this.handleError({ reject, req, res, timeout })
          shutDown()
        } else {
          await this.handleSuccess({
            privateKey,
            resolve,
            reject,
            res,
            timeout,
            state,
            exchangeCode: exchangeCodeFromCallback(req.query),
          })
          shutDown()
        }
      })

      this.logger.info(
        `\nAttempting to automatically open the authentication page in your default browser.\n` +
          `\nIf the browser doesn't open automatically, or if your default browser isn't Google Chrome, please open the following URL in the Chrome browser:\n` +
          `\n${chalk.underline(authUrl)}\n\n`,
      )

      this.openBrowser(authUrl.href).catch(() => {
        // The URL is printed above, so the user can still open it by hand.
        this.logger.debug('Could not open the browser automatically')
      })
    })
  }

  private async requestAuthUrl(
    publicKey: KeyLike,
    provider?: Parameters<AuthProvider['authenticate']>[0]['provider'],
  ): Promise<{ authUrl: URL; state: string }> {
    const authUrl = await bffService.postAuthUrl(await JWKToPem(publicKey), provider)
    const state = authUrl.searchParams.get('state')
    if (!state) {
      throw new Error('Unexpected error occurred. state parameter missing')
    }

    return { authUrl, state }
  }

  /**
   * Starts the callback server on every loopback address. Fails with a clear message when the port is taken on
   * either loopback address. On macOS a process listening on every interface does not stop these binds, but
   * loopback connections then reach the CLI's more specific listener, so that process cannot receive the callback.
   */
  private async startCallbackServers(
    app: express.Express,
    port: number,
    onError: (error: Error) => void,
  ): Promise<http.Server[]> {
    const servers: http.Server[] = []
    try {
      for (const host of CALLBACK_HOSTS) {
        const server = http.createServer(app)
        try {
          // eslint-disable-next-line no-await-in-loop
          await listen(server, port, host)
          server.on('error', onError)
          servers.push(server)
          this.logger.debug(`Callback server listening on ${host}:${port}`)
        } catch (error) {
          if (host === '::1' && IPV6_UNAVAILABLE.has((error as NodeJS.ErrnoException).code ?? '')) {
            this.logger.debug('IPv6 loopback is unavailable; listening on IPv4 only')
            continue
          }

          throw error
        }
      }
    } catch (error) {
      servers.forEach((server) => server.close())
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE') throw new Error(portUnavailableMessage(port))
      if (code === 'EACCES') throw new Error(portNotPermittedMessage(port))

      throw error
    }

    return servers
  }

  /**
   * Handles `Success` case when the user accepts
   * the access to the personal data.
   * This is the example of the accept endpoint call:
   * http://127.0.0.1:64287/callback?exchange_code=<one-time code>
   *
   * The Portal backend sends the one-time exchange code only to the browser that completed the login, through this
   * loopback redirect. The session is collected with both the state and the code. A callback without a code fails
   * the login: the state alone is in the login link, so it does not show who completed the login.
   * @param params
   * @private
   */
  private async handleSuccess(params: {
    privateKey: KeyLike
    resolve: (value: string | PromiseLike<string>) => void
    reject: (reason?: any) => void
    res: express.Response
    timeout: NodeJS.Timeout
    state: string
    exchangeCode: string | undefined
  }) {
    const { privateKey, resolve, reject, res, timeout, state, exchangeCode } = params

    clearTimeout(timeout)
    if (!exchangeCode) {
      this.logger.debug('The login callback carried no valid exchange code')
      reject(MISSING_EXCHANGE_CODE_MESSAGE)
      res.end(authResultPage('Login failed', MISSING_EXCHANGE_CODE_MESSAGE))
      return
    }

    try {
      this.logger.debug('Getting session')
      const encryptedSessionIdBase64 = await bffService.getSessionId(state, exchangeCode)
      const encryptedSessionId = Buffer.from(encryptedSessionIdBase64, 'base64').toString('utf-8')
      const sessionId = await decryptSessionIdWithPrivateKey(encryptedSessionId, privateKey)
      this.logger.debug('Received session')
      await credentialsVault.setSessionId(sessionId)
      this.logger.debug('Session stored in vault')
      resolve(sessionId)
      res.end(
        authResultPage(
          'Logged in successfully',
          'Head back to the terminal to continue using Affinidi CLI.<br><br>You can also access our services from the <a href="https://portal.affinidi.com" target="_blank" rel="noopener noreferrer">Affinidi Portal</a>',
        ),
      )
    } catch (error) {
      // Only the message: a raw HTTP error object carries the request headers, including the session cookie.
      this.logger.info(error instanceof Error ? error.message : 'Login failed')
      const errorMessage = authErrorMessage()
      reject(errorMessage)
      res.end(authResultPage('Login failed', errorMessage))
    }
  }

  /**
   * Handles `Error` case when there is an error or the
   * user rejects the access to the personal data.
   * This is the example of the reject endpoint call:
   * http://127.0.0.1:64287/callback?state=error&error=access_denied&description=request_declined
   * @param params
   * @private
   */
  private handleError(params: {
    reject: (reason?: any) => void
    req: express.Request
    res: express.Response
    timeout: NodeJS.Timeout
  }) {
    const { res, req, reject, timeout } = params
    const { type, description } = req.query
    clearTimeout(timeout)
    const errorMessage = authErrorMessage(type as string, description as string)
    reject(errorMessage)
    res.end(authResultPage('Login failed', errorMessage))
  }

  private shutDownServer(server: http.Server): void {
    server.close((error: unknown) => {
      if (error) {
        this.logger.error(`Error while shutting down the express server: ${(error as Error).message}`)
        return
      }
      this.logger.debug('Express server has been successfully shut down')
    })
  }
}
