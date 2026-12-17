import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { runCommand } from '@oclif/test'
import { expect } from 'chai'
import nock from 'nock'
import { config } from '../../../src/services/env-config.js'

const configuration = {
  name: 'imported',
  description: 'kept',
  redirectUris: ['http://localhost:8080/callback'],
  postLogoutRedirectUris: ['http://localhost:8080/logout'],
  vpDefinition: '{}',
  idTokenMapping: [{ sourceField: 'a', idTokenClaim: 'b', inputDescriptorId: 'c' }],
  failOnMappingConflict: true,
  scope: 'openid',
}

describe('login import-configs', () => {
  let dir: string
  let sent: { data: { configurations: Record<string, unknown>[] } }[]

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'affinidi-import-'))
    sent = []
    nock(config.bffHost)
      .post('/api/login/import-login-configs', (body) => sent.push(body) > 0)
      .reply(200, { configurations: [] })
  })

  afterEach(async () => {
    nock.cleanAll()
    await rm(dir, { recursive: true, force: true })
  })

  it('sends the validated configurations, without fields outside the schema', async () => {
    const path = join(dir, 'configs.json')
    const fileData = {
      unexpectedTopLevel: true,
      configurations: [{ ...configuration, unexpectedField: 'dropped' }],
    }
    await writeFile(path, JSON.stringify({ data: fileData }))

    const { error } = await runCommand(['login import-configs', `--path=${path}`, '--no-input'])

    expect(error).to.equal(undefined)
    expect(sent).to.have.length(1)
    expect(sent[0].data).to.deep.equal({ configurations: [configuration] })
  })

  it('accepts null in optional fields, as before they were validated', async () => {
    const path = join(dir, 'configs.json')
    const withNulls = { ...configuration, description: null, scope: null, postLogoutRedirectUris: null }
    await writeFile(path, JSON.stringify({ data: { configurations: [withNulls] } }))

    const { error } = await runCommand(['login import-configs', `--path=${path}`, '--no-input'])

    expect(error).to.equal(undefined)
    expect(sent[0].data.configurations[0]).to.deep.equal(withNulls)
  })

  it('sends nothing when a configuration is invalid', async () => {
    const path = join(dir, 'configs.json')
    await writeFile(
      path,
      JSON.stringify({ data: { configurations: [{ ...configuration, redirectUris: ['not a url'] }] } }),
    )

    const { error } = await runCommand(['login import-configs', `--path=${path}`, '--no-input'])

    expect(error).not.to.equal(undefined)
    expect(sent).to.be.empty
  })
})
