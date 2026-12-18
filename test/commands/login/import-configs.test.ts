import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { runCommand } from '@oclif/test'
import { expect } from 'chai'
import nock from 'nock'
import { config } from '../../../src/services/env-config.js'

// Every field the backend's import route keeps.
const configuration = {
  name: 'imported',
  redirectUris: ['http://localhost:8080/callback'],
  presentationDefinition: { id: 'pd-1', input_descriptors: [{ id: 'email_vc' }] },
  idTokenMapping: [{ sourceField: '$.credentialSubject.email', idTokenClaim: 'email' }],
  claimFormat: 'array',
  clientMetadata: { name: 'App', origin: 'https://app.test', logo: 'https://app.test/logo.png' },
  tokenEndpointAuthMethod: 'client_secret_post',
}

// Fields the route drops, in the shapes an export or a hand-edited file may hold them.
const ignored = {
  description: null,
  scope: 'openid',
  postLogoutRedirectUris: ['myapp://logout'],
  vpDefinition: '{}',
  failOnMappingConflict: true,
  configurationId: 'config-1',
}

describe('login import-configs', () => {
  let dir: string
  let sent: { data: { configurations: Record<string, unknown>[] } }[]

  const importFile = async (data: unknown) => {
    const path = join(dir, 'configs.json')
    await writeFile(path, JSON.stringify({ data }))
    return runCommand(['login import-configs', `--path=${path}`, '--no-input'])
  }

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

  it('sends every field the import route keeps, unchanged', async () => {
    const { error } = await importFile({ configurations: [configuration] })

    expect(error).to.equal(undefined)
    expect(sent[0].data).to.deep.equal({ configurations: [configuration] })
  })

  it('drops the fields the import route ignores instead of refusing the file', async () => {
    const withExtras = {
      ...configuration,
      ...ignored,
      idTokenMapping: [{ ...configuration.idTokenMapping[0], inputDescriptorId: 'email_vc' }],
      clientMetadata: { ...configuration.clientMetadata, domainVerified: true },
    }

    const { error } = await importFile({ unexpectedTopLevel: true, configurations: [withExtras] })

    expect(error).to.equal(undefined)
    expect(sent[0].data).to.deep.equal({ configurations: [configuration] })
  })

  it('sends nothing when a configuration is invalid', async () => {
    const { error } = await importFile({ configurations: [{ ...configuration, redirectUris: ['not a url'] }] })

    expect(error).not.to.equal(undefined)
    expect(sent).to.be.empty
  })
})
