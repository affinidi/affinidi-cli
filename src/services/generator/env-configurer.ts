import { constants } from 'fs'
import { open, readFile } from 'fs/promises'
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

// O_NOFOLLOW refuses a symbolic link at .env, so the secrets cannot be written through it into another file.
// Windows has no such flag, so there it adds nothing.
// eslint-disable-next-line no-bitwise -- open flags are a bit mask
const ENV_OPEN_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0)

// The values to write, in file order. A value that is missing is skipped and its entry keeps its placeholder.
const envValues = (loginParams: Partial<LoginParams>, tokenParams?: TokenParams): [EnvName, string][] => {
  const values: [EnvName, string | undefined][] = [
    ['PROVIDER_CLIENT_ID', loginParams.clientId],
    ['PROVIDER_CLIENT_SECRET', loginParams.clientSecret],
    ['PROVIDER_ISSUER', loginParams.issuer],
    ['NEXT_PUBLIC_SOCIAL_CONNECTOR_NAME', loginParams.connectionName || undefined],
    ['PROJECT_ID', tokenParams?.projectId],
    ['TOKEN_ID', tokenParams?.tokenId],
    ['PRIVATE_KEY', tokenParams?.privateKey],
  ]
  return values.filter((entry): entry is [EnvName, string] => typeof entry[1] === 'string')
}

const assertWritable = (name: EnvName, value: string) => {
  if (value.includes('"') || (!MULTILINE_VALUES.has(name) && /[\r\n]/.test(value))) {
    // The value itself is not shown: it may be a secret.
    throw new CLIError(`The value for ${name} contains a double quote or line break and cannot be written to .env.`)
  }
}

/**
 * Checks that every given value can be written to .env, without writing anything. Callers run it on values a
 * user typed before creating resources that depend on them, so a refused value does not leave them behind.
 */
export function assertEnvValuesWritable(loginParams: Partial<LoginParams>, tokenParams?: TokenParams): void {
  for (const [name, value] of envValues(loginParams, tokenParams)) assertWritable(name, value)
}

// Sets the quoted value of `name`. The value is inserted literally: a function replacer ignores `$&`, `$1` and
// the other replacement patterns that a secret might happen to contain.
const setValue = (content: string, name: EnvName, value: string) =>
  content.replace(ENV_ENTRIES[name], () => `${name}="${value}"`)

export async function configureAppEnvironment(path: string, loginParams: LoginParams, tokenParams?: TokenParams) {
  const donEnv = `${path}/.env`
  const donEnvExample = `${path}/.env.example`

  // Every value is checked before anything is written, so a refused value leaves the file as it was.
  assertEnvValuesWritable(loginParams, tokenParams)

  let envContent = await readFile(donEnvExample, 'utf-8')
  for (const [name, value] of envValues(loginParams, tokenParams)) envContent = setValue(envContent, name, value)

  const handle = await open(donEnv, ENV_OPEN_FLAGS, ENV_FILE_MODE).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ELOOP') throw new CLIError(`${donEnv} is a symbolic link. Remove it and run the command again.`)
    throw error
  })
  try {
    // The mode given to open applies only to a new file, so an existing .env is restricted on the open file
    // before the secrets are written to it.
    await handle.chmod(ENV_FILE_MODE)
    await handle.writeFile(envContent, 'utf-8')
  } finally {
    await handle.close()
  }
}
