import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { expect } from 'chai'
import { parse } from 'dotenv'
import { v4 as uuidv4 } from 'uuid'
import { SupportedAlgorithms } from '../../src/common/constants.js'
import { generateKeyPair } from '../../src/helpers/token.js'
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
  // The mode is set on the open file before the secrets are written; this checks the result.
  ;(isWindows ? it.skip : it)('restricts an existing .env', async () => {
    await writeFile(join(dir, '.env'), 'OLD=1', { mode: 0o644 })

    await configureAppEnvironment(dir, LOGIN, TOKEN)

    expect(await permissions(join(dir, '.env'))).to.equal(ENV_FILE_MODE.toString(8))
  })

  const refusal = async (login: typeof LOGIN, token?: typeof TOKEN) => {
    let error: Error | undefined
    await configureAppEnvironment(dir, login, token).catch((thrown) => {
      error = thrown
    })
    return error
  }

  // Each value breaks one rule only, so each test fails if its own rule is removed.
  it('refuses a value with a double quote, which could end the entry, without showing it', async () => {
    const error = await refusal({ ...LOGIN, clientSecret: 'abc"def' })

    expect(error?.message).to.contain('PROVIDER_CLIENT_SECRET')
    expect(error?.message).not.to.contain('abc')
  })

  it('refuses a line break outside the private key', async () => {
    const error = await refusal({ ...LOGIN, issuer: 'https://issuer.test\nINJECTED=1' })

    expect(error?.message).to.contain('PROVIDER_ISSUER')
  })

  it('refuses a carriage return outside the private key', async () => {
    const error = await refusal({ ...LOGIN, clientId: 'client-1\rINJECTED=1' })

    expect(error?.message).to.contain('PROVIDER_CLIENT_ID')
  })

  // Windows has no O_NOFOLLOW, and creating a symbolic link there needs extra rights.
  ;(isWindows ? it.skip : it)('refuses to write through a symbolic link at .env', async () => {
    const target = join(dir, 'elsewhere')
    await writeFile(target, 'UNTOUCHED=1')
    await symlink(target, join(dir, '.env'))

    const error = await refusal(LOGIN)

    expect(error?.message).to.contain('is a symbolic link')
    expect(await readFile(target, 'utf-8')).to.equal('UNTOUCHED=1')
  })

  it('keeps the placeholder of a value that is missing', async () => {
    const { issuer, ...withoutIssuer } = LOGIN

    await configureAppEnvironment(dir, withoutIssuer as typeof LOGIN)

    const env = await readFile(join(dir, '.env'), 'utf-8')
    expect(issuer).to.be.a('string')
    expect(env).to.contain('PROVIDER_ISSUER=""')
    expect(env).to.contain('PROVIDER_CLIENT_SECRET="secret-1"')
  })

  it('leaves an existing .env unchanged when a value is refused', async () => {
    await writeFile(join(dir, '.env'), 'OLD=1')

    await refusal({ ...LOGIN, clientSecret: 'a"b' })

    expect(await readFile(join(dir, '.env'), 'utf-8')).to.equal('OLD=1')
  })

  // The key generate app creates, read back the way the sample apps load .env (dotenv).
  it('round-trips a real generated private key through .env', async () => {
    const privateKey = generateKeyPair(uuidv4(), SupportedAlgorithms.RS256).privateKey as string

    await configureAppEnvironment(dir, LOGIN, { ...TOKEN, privateKey })

    const env = parse(await readFile(join(dir, '.env'), 'utf-8'))
    expect(env.PRIVATE_KEY).to.equal(privateKey)
    expect(env.PROVIDER_CLIENT_SECRET).to.equal(LOGIN.clientSecret)
  })

  it('writes a private key that spans several lines', async () => {
    const privateKey = '-----BEGIN PRIVATE KEY-----\nline-1\nline-2\n-----END PRIVATE KEY-----\n'

    await configureAppEnvironment(dir, LOGIN, { ...TOKEN, privateKey })

    expect(await readFile(join(dir, '.env'), 'utf-8')).to.contain(`PRIVATE_KEY="${privateKey}"`)
  })

  it('writes a secret containing replacement patterns literally', async () => {
    const clientSecret = "a$&b$'c$`d$1e"

    await configureAppEnvironment(dir, { ...LOGIN, clientSecret })

    const env = await readFile(join(dir, '.env'), 'utf-8')
    expect(env).to.contain(`PROVIDER_CLIENT_SECRET="${clientSecret}"`)
  })
})
