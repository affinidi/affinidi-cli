import { chmod, readFile, writeFile } from 'fs/promises'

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

// Sets the quoted value of `name`. The value is inserted literally: a function replacer ignores
// `$&`, `$1` and the other replacement patterns that a secret might happen to contain.
const setValue = (content: string, name: string, value: string) =>
  content.replace(new RegExp(`${name}=".*"`), () => `${name}="${value}"`)

export async function configureAppEnvironment(path: string, loginParams: LoginParams, tokenParams?: TokenParams) {
  const donEnv = `${path}/.env`
  const donEnvExample = `${path}/.env.example`

  let envContent = await readFile(donEnvExample, 'utf-8')
  envContent = setValue(envContent, 'PROVIDER_CLIENT_ID', loginParams.clientId)
  envContent = setValue(envContent, 'PROVIDER_CLIENT_SECRET', loginParams.clientSecret)
  envContent = setValue(envContent, 'PROVIDER_ISSUER', loginParams.issuer)

  if (loginParams.connectionName) {
    envContent = setValue(envContent, 'NEXT_PUBLIC_SOCIAL_CONNECTOR_NAME', loginParams.connectionName)
  }

  if (tokenParams) {
    envContent = setValue(envContent, 'PROJECT_ID', tokenParams.projectId)
    envContent = setValue(envContent, 'TOKEN_ID', tokenParams.tokenId)
    envContent = setValue(envContent, 'PRIVATE_KEY', tokenParams.privateKey)
  }

  // `mode` applies only when the file is created, so an existing .env is restricted before it is written.
  await chmod(donEnv, ENV_FILE_MODE).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  await writeFile(donEnv, envContent, { encoding: 'utf-8', mode: ENV_FILE_MODE })
}
