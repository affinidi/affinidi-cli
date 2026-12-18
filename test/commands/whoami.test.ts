import { runCommand } from '@oclif/test'
import { expect } from 'chai'
import nock from 'nock'
import { config } from '../../src/services/env-config.js'

const whoami = {
  sub: 'subject-1',
  did: 'did:key:test',
  sessionId: 'SESSION-ID-VALUE',
  accessToken: 'ACCESS-TOKEN-VALUE',
  projectScopedToken: 'PROJECT-SCOPED-TOKEN-VALUE',
  projectContext: 'project-1',
  projectList: { projects: [{ id: 'project-1', name: 'Default Project' }] },
}

describe('whoami', () => {
  beforeEach(() => {
    nock(config.bffHost).get('/api/whoami').reply(200, whoami)
  })

  afterEach(() => nock.cleanAll())

  it('leaves the session credentials out of the terminal output', async () => {
    const { stdout, stderr } = await runCommand(['whoami'])

    expect(stdout).to.contain('subject-1')
    expect(stdout).to.contain('Default Project')
    for (const secret of ['SESSION-ID-VALUE', 'ACCESS-TOKEN-VALUE', 'PROJECT-SCOPED-TOKEN-VALUE']) {
      expect(stdout + stderr).not.to.contain(secret)
    }

    expect(stderr).to.contain('Use --json to include them')
  })

  it('keeps the terminal output valid JSON', async () => {
    const { stdout } = await runCommand(['whoami'])

    expect(JSON.parse(stdout)).to.deep.equal({
      sub: whoami.sub,
      did: whoami.did,
      projectContext: whoami.projectContext,
      projectList: whoami.projectList,
    })
  })

  it('returns every field with --json, for scripts', async () => {
    const { stdout } = await runCommand(['whoami', '--json'])

    expect(JSON.parse(stdout)).to.deep.equal(whoami)
  })
})
