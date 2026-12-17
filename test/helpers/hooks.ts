import nock from 'nock'
import { credentialsVault } from '../../src/services/credentials-vault.js'

export const TEST_SESSION_ID = 'test-session-id'

// Local servers that tests start themselves. `localhost` stays blocked: it is the backend host in tests.
const isLoopback = (host: string) => /^(127\.0\.0\.1|\[?::1\]?)(:\d+)?$/.test(host)

// Applied before every test in every file. Tests never use the developer's real session (a failing request can
// print its Cookie header) and never reach a real server; only nock interceptors and local servers answer.
// A test may override these stubs; they are applied again before the next test.
export const mochaHooks = {
  beforeEach() {
    credentialsVault.getSessionId = async () => TEST_SESSION_ID
    credentialsVault.setSessionId = async () => undefined
    credentialsVault.clear = async () => undefined
    nock.disableNetConnect()
    nock.enableNetConnect(isLoopback)
  },
}
