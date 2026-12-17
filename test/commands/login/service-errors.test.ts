import { runCommand } from '@oclif/test'
import { expect } from 'chai'
import nock from 'nock'
import { ServiceResourceIds } from '../../../src/common/constants.js'
import { NoResponseFromServer } from '../../../src/services/affinidi/errors.js'
import { config } from '../../../src/services/env-config.js'

const VP_ADAPTER_URL = `${config.bffHost}/vpa`
const CONFIGURATIONS = '/v1/login/configurations'

const listConfigs = () => runCommand(['login list-configs'])
const createConfig = () =>
  runCommand(['login create-config', '--name=probe', '--redirect-uris=http://localhost:3000/cb', '--no-input'])

// Commands built on the TDK clients get errors from a separate copy of axios, and errors the TDK does not
// retry arrive wrapped in its own SdkError. Both must get the same messages as the CLI's own client.
describe('errors from commands built on the TDK clients', () => {
  afterEach(() => nock.cleanAll())

  describe('without a response', () => {
    it('reports a refused connection on a GET, which the TDK retries', async () => {
      nock(VP_ADAPTER_URL).get(CONFIGURATIONS).times(10).replyWithError({ code: 'ECONNREFUSED' })

      const { error } = await listConfigs()

      expect(error?.message).to.contain(`${NoResponseFromServer} (ECONNREFUSED)`)
    })

    it('reports a DNS failure on a POST, which the TDK does not retry', async () => {
      nock(VP_ADAPTER_URL).post(CONFIGURATIONS).replyWithError({ code: 'ENOTFOUND' })

      const { error } = await createConfig()

      expect(error?.message).to.contain(NoResponseFromServer)
    })

    it('reports a timeout on a GET', async () => {
      nock(VP_ADAPTER_URL).get(CONFIGURATIONS).times(10).replyWithError({ code: 'ECONNABORTED' })

      const { error } = await listConfigs()

      expect(error?.message).to.contain(NoResponseFromServer)
    })
  })

  describe('with an error response', () => {
    it('reports a server error on a GET', async () => {
      nock(VP_ADAPTER_URL).get(CONFIGURATIONS).times(10).reply(500, {})

      const { error } = await listConfigs()

      expect(error?.message).to.contain('Unexpected error occurred')
    })

    it('reports a server error on a POST', async () => {
      nock(VP_ADAPTER_URL).post(CONFIGURATIONS).reply(500, {})

      const { error } = await createConfig()

      expect(error?.message).to.contain('Unexpected error occurred')
    })

    it('tells the user to log in again on a 401', async () => {
      nock(VP_ADAPTER_URL).get(CONFIGURATIONS).reply(401, {})

      const { error } = await listConfigs()

      expect(error?.message).to.contain('You are not authorized to perform this action')
    })

    it('reports an expired session', async () => {
      nock(VP_ADAPTER_URL)
        .get(CONFIGURATIONS)
        .reply(401, { name: 'InvalidJwtTokenError', details: [{ issue: 'jwt-expired' }] })

      const { error } = await listConfigs()

      expect(error?.message).to.contain('Your session has expired')
    })

    // The body the backend's minimum CLI version check sends.
    const versionCheckBody = {
      httpCode: 400,
      errorCode: 1,
      errorCodeStr: 'CLIVersionInvalid',
      message:
        'Your Affinidi CLI version does not meet requirements (minimum required version is 9.9.9). Please upgrade.',
    }

    it('shows the upgrade message from the minimum CLI version check', async () => {
      nock(VP_ADAPTER_URL).get(CONFIGURATIONS).reply(400, versionCheckBody)

      const { error } = await listConfigs()

      expect(error?.message).to.contain('Please upgrade')
    })

    it("shows the upgrade message through the CLI's own client too", async () => {
      nock(config.bffHost).get('/api/whoami').reply(400, versionCheckBody)

      const { error } = await runCommand(['whoami'])

      expect(error?.message).to.contain('Please upgrade')
    })

    it("names the project's limit when it is reached", async () => {
      nock(VP_ADAPTER_URL).post(CONFIGURATIONS).reply(400, { name: 'ResourceLimitExceededError' })
      nock(config.bffHost).get('/api/project').reply(200, { id: 'project-1' })
      nock(config.bffHost)
        .get('/api/stats/project-1')
        .reply(200, {
          projects: [{ limits: [{ resourceId: ServiceResourceIds.VPA_CONFIGURATIONS, initialValue: 11 }] }],
        })

      const { error } = await createConfig()

      expect(error?.message).to.contain('You can create a maximum of 11 Login configurations')
    })
  })
})
