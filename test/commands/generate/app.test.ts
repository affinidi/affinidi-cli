import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
import http from 'http'
import { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { captureOutput } from '@oclif/test'
import { expect } from 'chai'
import { parse } from 'dotenv'
import nock from 'nock'
import GenerateApp from '../../../src/commands/generate/app.js'
import { config } from '../../../src/services/env-config.js'

const CLIENT_SECRET = 'AFFINIDI-CLIENT-SECRET-VALUE'
const AUTH0_CLIENT_SECRET = 'AUTH0-CLIENT-SECRET-VALUE'
const isWindows = process.platform === 'win32'

const ENV_EXAMPLE = [
  'PROVIDER_CLIENT_ID=""',
  'PROVIDER_CLIENT_SECRET=""',
  'PROVIDER_ISSUER=""',
  'NEXT_PUBLIC_SOCIAL_CONNECTOR_NAME=""',
  'PROJECT_ID=""',
  'TOKEN_ID=""',
  'PRIVATE_KEY=""',
  '',
].join('\n')

const sampleApp = (callbackUrl: string) => ({
  redirectUris: {
    callbackUrl,
    logOutUrl: 'http://localhost:3000',
    webOriginUrl: 'http://localhost:3000',
  },
  metadata: {
    name: 'Next.js sample',
    description: 'test',
    idp: { name: 'idp', link: 'https://idp.test' },
    framework: { name: 'Next.js', icon: '', link: '' },
    language: { name: 'TypeScript', icon: '', link: '' },
    library: { name: 'NextAuth.js', icon: '', link: '' },
    token: { policy: { actions: ['vpa:*'] } },
  },
})

const APPS = {
  'affinidi-nextjs-nextauthjs': sampleApp('http://localhost:3000/api/auth/callback/affinidi'),
  'auth0-nextjs-nextauthjs': sampleApp('http://localhost:3000/api/auth/callback/auth0'),
}

const IAM_URL = `${config.bffHost}/iam`
const VPA_URL = `${config.bffHost}/vpa`

type Answers = { confirms: boolean[]; auth0Domain?: string; useExistingConfig?: boolean; typedClientSecret?: string }

// Scripted answers for the prompts, and a clone that writes the sample's .env.example like the real one.
const scriptIo = (answers: Answers, cloned: string[]): typeof GenerateApp.io =>
  ({
    confirm: async () => answers.confirms.shift() ?? false,
    // The first login configuration choice is "Create new login config"; the second an existing one.
    select: async ({ choices }: { choices: { value: unknown }[] }) =>
      answers.useExistingConfig && choices.length > 1 ? choices[1].value : choices[0].value,
    input: async ({ message, default: suggested }: { message: string; default?: string }) =>
      message.includes('Auth0 tenant URL') ? answers.auth0Domain : suggested,
    password: async ({ message }: { message: string }) =>
      message.includes('client secret') ? answers.typedClientSecret : 'AUTH0-ACCESS-TOKEN',
    clone: async (source: string, destination: string) => {
      cloned.push(source)
      await mkdir(destination, { recursive: true })
      await writeFile(join(destination, '.env.example'), ENV_EXAMPLE)
    },
  } as unknown as typeof GenerateApp.io)

const mockAppsAndLoginConfig = () => {
  nock('https://api.github.com')
    .get('/repos/affinidi/reference-app-affinidi-vault/contents/samples/apps.json')
    .reply(200, { content: Buffer.from(JSON.stringify(APPS)).toString('base64') })
  nock(VPA_URL).get('/v1/login/configurations').reply(200, { configurations: [] })
  nock(VPA_URL)
    .post('/v1/login/configurations')
    .reply(200, {
      configurationId: 'config-1',
      auth: { clientId: 'client-1', clientSecret: CLIENT_SECRET, issuer: 'https://issuer.test' },
    })
}

const mockToken = () => {
  nock(config.bffHost).get('/api/project').reply(200, { id: 'project-1', name: 'Test Project' })
  nock(IAM_URL).post('/v1/tokens').reply(200, { id: 'token-1', name: 'sample-app-token' })
  nock(IAM_URL).patch('/v1/tokens/token-1').reply(200, { id: 'token-1', name: 'sample-app-token' })
  nock(IAM_URL).post('/v1/projects/principals').reply(200)
  nock(IAM_URL).put('/v1/policies/principals/token-1?principalType=token').reply(200, {})
}

describe('generate app', () => {
  const defaultIo = GenerateApp.io
  let dir: string
  let appDir: string
  let cloned: string[]

  const generate = (provider: string, answers: Answers) => {
    GenerateApp.io = scriptIo(answers, cloned)
    return captureOutput(() =>
      GenerateApp.run(['-a', provider, '-f', 'nextjs', '-l', 'nextauthjs', '-p', appDir], import.meta.url),
    )
  }

  const readEnv = async () => parse(await readFile(join(appDir, '.env'), 'utf-8'))

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'affinidi-generate-'))
    appDir = join(dir, 'app')
    cloned = []
  })

  afterEach(async () => {
    GenerateApp.io = defaultIo
    nock.cleanAll()
    await rm(dir, { recursive: true, force: true })
  })

  it('writes the client secret and private key to .env, not to the terminal', async () => {
    mockAppsAndLoginConfig()
    mockToken()

    const { stdout, stderr, error } = await generate('affinidi', { confirms: [true, true] })

    expect(error).to.equal(undefined)
    expect(cloned).to.deep.equal(['affinidi/reference-app-affinidi-vault/samples/affinidi-nextjs-nextauthjs'])
    const output = stdout + stderr
    expect(output).not.to.contain(CLIENT_SECRET)
    expect(output).not.to.contain('-----BEGIN')
    expect(output).to.contain('client-1')

    const env = await readEnv()
    expect(env.PROVIDER_CLIENT_ID).to.equal('client-1')
    expect(env.PROVIDER_CLIENT_SECRET).to.equal(CLIENT_SECRET)
    expect(env.PROVIDER_ISSUER).to.equal('https://issuer.test')
    expect(env.PROJECT_ID).to.equal('project-1')
    expect(env.TOKEN_ID).to.equal('token-1')
    expect(env.PRIVATE_KEY).to.match(/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----\n?$/)
    if (!isWindows) expect(((await stat(join(appDir, '.env'))).mode % 0o1000).toString(8)).to.equal('600')
  })

  it('keeps the client secret in .env when a later step fails', async () => {
    mockAppsAndLoginConfig()
    nock(config.bffHost).get('/api/project').reply(200, { id: 'project-1', name: 'Test Project' })
    nock(IAM_URL).post('/v1/tokens').reply(500, {})

    const { stdout, stderr, error } = await generate('affinidi', { confirms: [true, true] })

    expect(error?.message).to.contain('Unexpected error occurred')
    expect(stdout + stderr).not.to.contain(CLIENT_SECRET)
    expect((await readEnv()).PROVIDER_CLIENT_SECRET).to.equal(CLIENT_SECRET)
  })

  it('refuses a typed client secret that .env cannot hold before creating a token', async () => {
    nock('https://api.github.com')
      .get('/repos/affinidi/reference-app-affinidi-vault/contents/samples/apps.json')
      .reply(200, { content: Buffer.from(JSON.stringify(APPS)).toString('base64') })
    nock(VPA_URL)
      .get('/v1/login/configurations')
      .reply(200, {
        configurations: [
          {
            configurationId: 'config-2',
            name: 'Existing',
            auth: { clientId: 'client-2', issuer: 'https://issuer.test' },
          },
        ],
      })
    const tokenCall = nock(IAM_URL).post('/v1/tokens').reply(200, { id: 'token-1' })

    const { error } = await generate('affinidi', {
      confirms: [true, true],
      useExistingConfig: true,
      typedClientSecret: 'typed"secret',
    })

    expect(error?.message).to.contain('PROVIDER_CLIENT_SECRET')
    expect(error?.message).not.to.contain('typed')
    expect(tokenCall.isDone()).to.equal(false)
  })

  it('names the token and how to remove it when its permissions cannot be set', async () => {
    mockAppsAndLoginConfig()
    nock(config.bffHost).get('/api/project').reply(200, { id: 'project-1', name: 'Test Project' })
    nock(IAM_URL).post('/v1/tokens').reply(200, { id: 'token-1', name: 'sample-app-token' })
    nock(IAM_URL).patch('/v1/tokens/token-1').reply(200, { id: 'token-1', name: 'sample-app-token' })
    nock(IAM_URL).post('/v1/projects/principals').reply(500, {})

    const { error } = await generate('affinidi', { confirms: [true, true] })

    expect(error?.message).to.contain('Personal Access Token token-1 was created')
    expect(error?.message).to.contain('`affinidi token delete-token -i token-1`')
    expect((await readEnv()).PRIVATE_KEY).to.contain('-----BEGIN PRIVATE KEY-----')
  })

  describe('with the Auth0 sample', () => {
    let auth0: http.Server
    let auth0Domain: string
    let connectionRequests: Record<string, unknown>[]
    let auth0Requests: number

    beforeEach(async () => {
      connectionRequests = []
      auth0Requests = 0
      auth0 = http.createServer((req, res) => {
        auth0Requests++
        let body = ''
        req.on('data', (chunk) => {
          body += chunk
        })
        req.on('end', () => {
          res.setHeader('content-type', 'application/json')
          if (req.url === '/api/v2/clients') {
            res.end(JSON.stringify({ client_id: 'auth0-client-1', client_secret: AUTH0_CLIENT_SECRET }))
            return
          }

          connectionRequests.push(JSON.parse(body))
          res.statusCode = 201
          res.end('{}')
        })
      })
      await new Promise<void>((resolve) => {
        auth0.listen(0, '127.0.0.1', () => resolve())
      })
      auth0Domain = `http://127.0.0.1:${(auth0.address() as AddressInfo).port}`
    })

    afterEach(() => new Promise<void>((resolve) => auth0.close(() => resolve())))

    it('refuses an Auth0 tenant URL that .env cannot hold before contacting Auth0', async () => {
      mockAppsAndLoginConfig()

      const { error } = await generate('auth0', { confirms: [true, false], auth0Domain: `${auth0Domain}"x` })

      expect(error?.message).to.contain('PROVIDER_ISSUER')
      expect(auth0Requests).to.equal(0)
    })

    it('writes the Auth0 client credentials to .env and keeps both secrets off the terminal', async () => {
      mockAppsAndLoginConfig()

      const { stdout, stderr, error } = await generate('auth0', { confirms: [true, false], auth0Domain })

      expect(error).to.equal(undefined)
      const output = stdout + stderr
      expect(output).not.to.contain(CLIENT_SECRET)
      expect(output).not.to.contain(AUTH0_CLIENT_SECRET)
      // Warnings are wrapped and prefixed with › by oclif, so whitespace is normalised before matching.
      const text = output.replaceAll(/\s*›\s*/g, ' ').replaceAll(/\s+/g, ' ')
      expect(text).to.contain('until your Auth0 connection is set up with it')

      const env = await readEnv()
      expect(env.PROVIDER_CLIENT_ID).to.equal('auth0-client-1')
      expect(env.PROVIDER_CLIENT_SECRET).to.equal(AUTH0_CLIENT_SECRET)
      expect(env.PROVIDER_ISSUER).to.equal(auth0Domain)
      expect(env.NEXT_PUBLIC_SOCIAL_CONNECTOR_NAME).to.equal('Affinidi-nextjs')
      expect(connectionRequests).to.have.length(1)
    })
  })
})

describe('generate app: saving secrets', () => {
  type SaveSecrets = (save: () => Promise<void>, created: string, removeCommand: string) => Promise<void>
  const { saveSecrets } = GenerateApp.prototype as unknown as { saveSecrets: SaveSecrets }

  it('names what was created and how to remove it when the .env file cannot be written', async () => {
    let error: Error | undefined
    await saveSecrets(
      async () => {
        throw new Error("ENOENT: no such file or directory, open 'app/.env.example'")
      },
      'Login configuration config-1',
      'affinidi login delete-config -i config-1',
    ).catch((thrown) => {
      error = thrown
    })

    expect(error?.message).to.contain('Login configuration config-1 was created')
    expect(error?.message).to.contain('ENOENT')
    expect(error?.message).to.contain('`affinidi login delete-config -i config-1`')
  })

  it('does nothing more when the secrets are saved', async () => {
    let saved = false
    await saveSecrets(
      async () => {
        saved = true
      },
      'Personal Access Token token-1',
      'affinidi token delete-token -i token-1',
    )

    expect(saved).to.equal(true)
  })
})
