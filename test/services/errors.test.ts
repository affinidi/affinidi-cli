import axios from 'axios'
import { expect } from 'chai'
import nock from 'nock'
import { handleServiceError, NoResponseFromServer } from '../../src/services/affinidi/errors.js'
import { credentialsVault } from '../../src/services/credentials-vault.js'

const HOST = 'http://errors.test'
// A separate instance, like the CLI's own client: other modules install retries on the global axios.
const client = axios.create()

// Returns the error axios throws for a request that nock answers as configured.
const axiosErrorFor = async (setUp: (scope: nock.Interceptor) => void) => {
  setUp(nock(HOST).get('/x'))
  try {
    await client.get(`${HOST}/x`)
  } catch (error) {
    return error
  }

  throw new Error('expected the request to fail')
}

const thrownBy = (error: unknown) => {
  try {
    handleServiceError(error)
  } catch (thrown) {
    return thrown as Error
  }

  throw new Error('expected handleServiceError to throw')
}

describe('handleServiceError', () => {
  const originalClear = credentialsVault.clear
  let clearCalls: number

  beforeEach(() => {
    clearCalls = 0
    credentialsVault.clear = async () => {
      clearCalls++
    }
  })

  afterEach(() => {
    credentialsVault.clear = originalClear
    nock.cleanAll()
  })

  for (const status of [500, 502, 503]) {
    it(`keeps the stored session on a ${status} response`, async () => {
      const error = await axiosErrorFor((scope) => scope.reply(status, { traceId: 't-1' }))

      expect(thrownBy(error).message).to.contain('Unexpected error occurred')
      expect(clearCalls).to.equal(0)
    })
  }

  it('reports a network failure instead of crashing with a TypeError', async () => {
    const error = await axiosErrorFor((scope) => scope.replyWithError({ code: 'ECONNREFUSED' }))

    const thrown = thrownBy(error)

    expect(thrown).not.to.be.instanceOf(TypeError)
    expect(thrown.message).to.equal(`${NoResponseFromServer} (ECONNREFUSED)`)
    expect(clearCalls).to.equal(0)
  })

  it('handles a server error with an empty response body', async () => {
    const error = await axiosErrorFor((scope) => scope.reply(500))

    const thrown = thrownBy(error)

    expect(thrown).not.to.be.instanceOf(TypeError)
    expect(thrown.message).to.contain('Unexpected error occurred')
  })
})
