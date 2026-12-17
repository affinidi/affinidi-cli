import { runCommand } from '@oclif/test'
import { expect } from 'chai'
import nock from 'nock'
import { NoResponseFromServer } from '../../../src/services/affinidi/errors.js'
import { config } from '../../../src/services/env-config.js'

const VP_ADAPTER_URL = `${config.bffHost}/vpa`

// Commands built on the TDK clients get errors from a separate copy of axios; they must be handled the same way.
describe('errors from commands built on the TDK clients', () => {
  afterEach(() => nock.cleanAll())

  it('reports a network failure with the clear message', async () => {
    nock(VP_ADAPTER_URL).get('/v1/login/configurations').times(10).replyWithError({ code: 'ECONNREFUSED' })

    const { error } = await runCommand(['login list-configs'])

    expect(error?.message).to.contain(NoResponseFromServer)
  })

  it('reports a server error with the common message', async () => {
    nock(VP_ADAPTER_URL).get('/v1/login/configurations').times(10).reply(500, {})

    const { error } = await runCommand(['login list-configs'])

    expect(error?.message).to.contain('Unexpected error occurred')
  })
})
