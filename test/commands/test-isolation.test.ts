import { realpathSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { runCommand } from '@oclif/test'
import { expect } from 'chai'
import nock from 'nock'
import { config } from '../../src/services/env-config.js'
import { TEST_SESSION_ID } from '../helpers/hooks.js'

// Guards the test setup itself: commands run through @oclif/test load their own copy of the source modules.
describe('test isolation', () => {
  afterEach(() => nock.cleanAll())

  it('commands send the fake session, never one from the real keychain', async () => {
    let cookie: string | undefined
    nock(config.bffHost)
      .get('/api/whoami')
      .reply(function () {
        cookie = String(this.req.headers.cookie)
        return [200, { sub: 'subject-1' }]
      })

    await runCommand(['whoami'])

    // Compared without echoing the value, so a failure can never print a real session.
    expect(
      cookie === `${config.bffCookieName}=${TEST_SESSION_ID}`,
      'the request did not carry the fake session',
    ).to.equal(true)
  })

  it('uses a temporary home folder', () => {
    expect(realpathSync(homedir()).startsWith(realpathSync(tmpdir()))).to.equal(true)
  })
})
