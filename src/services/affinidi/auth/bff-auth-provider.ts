import http from 'http'
import chalk from 'chalk'
import express from 'express'
import helmet from 'helmet'
import { KeyLike } from 'jose'
import open from 'open'
import { check } from 'tcp-port-used'
import { authErrorMessage } from './auth-error-message.js'
import { authResultPage } from './auth-result-page.js'
import { AuthProvider, AuthProviderConfig } from './types.js'
import { JWKToPem, decryptSessionIdWithPrivateKey } from '../../../helpers/jwk.js'
import { credentialsVault } from '../../credentials-vault.js'
import { config } from '../../env-config.js'
import { bffService } from '../bff-service.js'
import { LoggerAdapter } from '../logger/logger-adapter.js'

export class BFFAuthProvider implements AuthProvider {
  private readonly logger: LoggerAdapter

  constructor({ logger }: AuthProviderConfig) {
    this.logger = logger
  }

  public async authenticate({
    privateKey,
    publicKey,
    provider,
  }: Parameters<AuthProvider['authenticate']>[0]): Promise<string> {
    const port = 64287
    const isPortInUse = await check(config.redirectPort)
    if (isPortInUse) {
      throw new Error(
        `\n💥 Port [${port}] is unavailable. Affinidi CLI is currently relying on it.\n` +
          `Please close the process that is using port [${port}] and try again.`,
      )
    }

    const authUrl = await bffService.postAuthUrl(await JWKToPem(publicKey), provider)
    const state = authUrl.searchParams.get('state')
    if (!state) {
      throw new Error('Unexpected error occurred. state parameter missing')
    }

    return new Promise<string>((resolve, reject) => {
      this.logger.debug('Start express server')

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
      const server = app.listen(port, () => {
        this.logger.debug(`Express server started listening on port ${port}`)
      })

      const timeout = setTimeout(() => {
        this.shutDownServer(server)
        reject(new Error(`Authentication timeout (${config.redirectTimeoutMs / 1000}s) exceeded`))
      }, config.redirectTimeoutMs)

      app.get('/callback', async (req, res) => {
        res.type('html')
        if (req.query.state === 'error') {
          this.handleError({ reject, req, res, timeout })
          this.shutDownServer(server)
        } else {
          const exchangeCode = req.query.exchange_code
          await this.handleSuccess({
            privateKey,
            resolve,
            reject,
            res,
            timeout,
            state,
            exchangeCode: typeof exchangeCode === 'string' ? exchangeCode : undefined,
          })
          this.shutDownServer(server)
        }
      })

      this.logger.info(
        `\nAttempting to automatically open the authentication page in your default browser.\n` +
          `\nIf the browser doesn't open automatically, or if your default browser isn't Google Chrome, please open the following URL in the Chrome browser:\n` +
          `\n${chalk.underline(authUrl)}\n\n`,
      )

      // eslint-disable-next-line @typescript-eslint/no-floating-promises
      open(authUrl.href)
    })
  }

  /**
   * Handles `Success` case when the user accepts
   * the access to the personal data.
   * This is the example of the accept endpoint call:
   * http://127.0.0.1:64287/callback?exchange_code=<one-time code>
   *
   * The BFF sends the one-time exchange code only to the browser that completed the login, via
   * this loopback redirect. The session can only be collected with both the state and the code,
   * so a login link started by someone else cannot hand them the session.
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
    try {
      if (!exchangeCode) {
        throw new Error('Exchange code missing from the login callback')
      }

      this.logger.debug(`Getting sessionId for state: ${JSON.stringify(state)}`)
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
      this.logger.info(error as string)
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
