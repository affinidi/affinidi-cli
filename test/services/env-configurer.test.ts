import { mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { expect } from 'chai'
import { configureAppEnvironment, ENV_FILE_MODE } from '../../src/services/generator/env-configurer.js'

const EXAMPLE = [
  'PROVIDER_CLIENT_ID=""',
  'PROVIDER_CLIENT_SECRET=""',
  'PROVIDER_ISSUER=""',
  'PROJECT_ID=""',
  'TOKEN_ID=""',
  'PRIVATE_KEY=""',
  '',
].join('\n')

const LOGIN = { clientId: 'client-1', clientSecret: 'secret-1', issuer: 'https://issuer.test' }
const TOKEN = { projectId: 'project-1', tokenId: 'token-1', privateKey: 'key-1' }
const isWindows = process.platform === 'win32'
// Permission bits of a file, as an octal string such as '600'.
const permissions = async (file: string) => ((await stat(file)).mode % 0o1000).toString(8)

describe('configureAppEnvironment', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'affinidi-env-'))
    await writeFile(join(dir, '.env.example'), EXAMPLE, { mode: 0o644 })
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('fills in the login and token values', async () => {
    await configureAppEnvironment(dir, LOGIN, TOKEN)

    const env = await readFile(join(dir, '.env'), 'utf-8')
    expect(env).to.contain('PROVIDER_CLIENT_SECRET="secret-1"')
    expect(env).to.contain('PRIVATE_KEY="key-1"')
    expect(env).to.contain('TOKEN_ID="token-1"')
  })

  // Windows has no POSIX file modes.
  ;(isWindows ? it.skip : it)('creates .env readable only by its owner', async () => {
    await configureAppEnvironment(dir, LOGIN, TOKEN)

    expect(await permissions(join(dir, '.env'))).to.equal(ENV_FILE_MODE.toString(8))
  })
  ;(isWindows ? it.skip : it)('restricts an existing .env before writing secrets into it', async () => {
    await writeFile(join(dir, '.env'), 'OLD=1', { mode: 0o644 })

    await configureAppEnvironment(dir, LOGIN, TOKEN)

    expect(await permissions(join(dir, '.env'))).to.equal(ENV_FILE_MODE.toString(8))
  })

  it('writes a secret containing replacement patterns literally', async () => {
    const clientSecret = "a$&b$'c$`d$1e"

    await configureAppEnvironment(dir, { ...LOGIN, clientSecret })

    const env = await readFile(join(dir, '.env'), 'utf-8')
    expect(env).to.contain(`PROVIDER_CLIENT_SECRET="${clientSecret}"`)
  })
})
