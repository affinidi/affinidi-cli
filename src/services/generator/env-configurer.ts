import { chmod, readFile, writeFile } from 'fs/promises'
import { CLIError } from '@oclif/core/errors'

export type LoginParams = {
  clientId: string
  clientSecret: string
  issuer: string
  connectionName?: string
}

export type TokenParams = {
  projectId: string
  tokenId: string
  privateKey: string
}

// The .env file holds the client secret and the token private key, so only the owner may read it.
export const ENV_FILE_MODE = 0o600

// The quoted entry of each value the CLI fills in. Fixed patterns, so no expression is built at run time.
const ENV_ENTRIES = {
  PROVIDER_CLIENT_ID: /PROVIDER_CLIENT_ID=".*"/,
  PROVIDER_CLIENT_SECRET: /PROVIDER_CLIENT_SECRET=".*"/,
  PROVIDER_ISSUER: /PROVIDER_ISSUER=".*"/,
  NEXT_PUBLIC_SOCIAL_CONNECTOR_NAME: /NEXT_PUBLIC_SOCIAL_CONNECTOR_NAME=".*"/,
  PROJECT_ID: /PROJECT_ID=".*"/,
  TOKEN_ID: /TOKEN_ID=".*"/,
  PRIVATE_KEY: /PRIVATE_KEY=".*"/,
} as const

type EnvName = keyof typeof ENV_ENTRIES

// Only the PEM private key spans several lines. Elsewhere a line break, and anywhere a double quote, could
// end the quoted entry and add lines of its own to the file.
const MULTILINE_VALUES: ReadonlySet<EnvName> = new Set(['PRIVATE_KEY'])

const assertWritable = (name: EnvName, value: string) => {
  if (value.includes('"') || (!MULTILINE_VALUES.has(name) && /[\r\n]/.test(value))) {
    // The value itself is not shown: it may be a secret.
    throw new CLIError(`The value for ${name} contains a double quote or line break and cannot be written to .env.`)
  }
}

// Sets the quoted value of `name`. The value is inserted literally: a function replacer ignores `$&`, `$1` and
// the other replacement patterns that a secret might happen to contain.
const setValue = (content: string, name: EnvName, value: string) =>
  content.replace(ENV_ENTRIES[name], () => `${name}="${value}"`)

export async function configureAppEnvironment(path: string, loginParams: LoginParams, tokenParams?: TokenParams) {
  const donEnv = `${path}/.env`
  const donEnvExample = `${path}/.env.example`

  const values: [EnvName, string][] = [
    ['PROVIDER_CLIENT_ID', loginParams.clientId],
    ['PROVIDER_CLIENT_SECRET', loginParams.clientSecret],
    ['PROVIDER_ISSUER', loginParams.issuer],
  ]
  if (loginParams.connectionName) values.push(['NEXT_PUBLIC_SOCIAL_CONNECTOR_NAME', loginParams.connectionName])
  if (tokenParams) {
    values.push(
      ['PROJECT_ID', tokenParams.projectId],
      ['TOKEN_ID', tokenParams.tokenId],
      ['PRIVATE_KEY', tokenParams.privateKey],
    )
  }

  // Every value is checked before anything is written, so a refused value leaves the file as it was.
  for (const [name, value] of values) assertWritable(name, value)

  let envContent = await readFile(donEnvExample, 'utf-8')
  for (const [name, value] of values) envContent = setValue(envContent, name, value)

  // `mode` applies only when the file is created, so an existing .env is restricted before it is written.
  await chmod(donEnv, ENV_FILE_MODE).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  await writeFile(donEnv, envContent, { encoding: 'utf-8', mode: ENV_FILE_MODE })
}
