import { expect } from 'chai'
import nock from 'nock'
import { LoginProviders } from '../../src/common/constants.js'
import { bffService } from '../../src/services/affinidi/bff-service.js'
import { credentialsVault } from '../../src/services/credentials-vault.js'
import { config } from '../../src/services/env-config.js'

const AUTH_URL = 'https://auth.example.com/oauth2/auth?state=abc'

describe('bffService', () => {
  afterEach(() => nock.cleanAll())

  describe('postAuthUrl', () => {
    it('sends the selected login provider to the BFF', async () => {
      nock(config.bffHost)
        .post('/api/auth/url', { publicKey: 'pem', uxClient: config.bffUxClient, provider: 'github' })
        .reply(200, { authUrl: AUTH_URL })

      const url = await bffService.postAuthUrl('pem', LoginProviders.GITHUB)

      expect(url.href).to.equal(AUTH_URL)
    })

    it('omits the provider when none is selected', async () => {
      nock(config.bffHost)
        .post('/api/auth/url', (body) => body.publicKey === 'pem' && !('provider' in body))
        .reply(200, { authUrl: AUTH_URL })

      const url = await bffService.postAuthUrl('pem')

      expect(url.href).to.equal(AUTH_URL)
    })
  })

  describe('getSessionId', () => {
    it('sends the one-time exchange code in a header, not in the URL', async () => {
      nock(config.bffHost, { reqheaders: { 'affinidi-exchange-code': 'one-time-code' } })
        .get('/api/session-id')
        .query((query) => query.state === 'abc' && Object.keys(query).length === 1)
        .reply(200, { sessionId: 'encrypted-session-id' })

      const sessionId = await bffService.getSessionId('abc', 'one-time-code')

      expect(sessionId).to.equal('encrypted-session-id')
    })
  })

  describe('logout', () => {
    const originalClear = credentialsVault.clear
    const originalGetSessionId = credentialsVault.getSessionId
    let clearCalls: number

    beforeEach(() => {
      clearCalls = 0
      credentialsVault.clear = async () => {
        clearCalls++
      }

      credentialsVault.getSessionId = async () => 'session-1'
    })

    afterEach(() => {
      credentialsVault.clear = originalClear
      credentialsVault.getSessionId = originalGetSessionId
    })

    it('removes the local session after the server ends it', async () => {
      nock(config.bffHost).post('/api/auth/logout').reply(200)

      await bffService.logout()

      expect(clearCalls).to.be.greaterThan(0)
    })

    for (const status of [401, 403]) {
      it(`completes the logout when the server no longer accepts the session (${status})`, async () => {
        nock(config.bffHost).post('/api/auth/logout').reply(status, {})

        await bffService.logout()

        expect(clearCalls).to.be.greaterThan(0)
      })
    }

    const failures: [string, (scope: nock.Interceptor) => nock.Scope][] = [
      ['a server error', (scope) => scope.reply(500, {})],
      ['a network failure', (scope) => scope.replyWithError({ code: 'ECONNREFUSED' })],
    ]

    for (const [name, reply] of failures) {
      it(`removes the local session and reports ${name}`, async () => {
        reply(nock(config.bffHost).post('/api/auth/logout'))

        let thrown: Error | undefined
        try {
          await bffService.logout()
        } catch (error) {
          thrown = error as Error
        }

        expect(clearCalls).to.be.greaterThan(0)
        expect(thrown).not.to.be.instanceOf(TypeError)
        expect(thrown?.message).to.contain('You are logged out on this machine')
      })
    }
  })
})
