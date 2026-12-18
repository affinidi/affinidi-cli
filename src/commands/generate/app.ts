import { JsonWebKeySetDto } from '@affinidi-tdk/iam-client'
import { confirm, input, password, select } from '@inquirer/prompts'
import { ux, Flags } from '@oclif/core'
import { CLIError } from '@oclif/core/errors'
import { v4 as uuidv4 } from 'uuid'
import z from 'zod'
import { BaseCommand } from '../../common/base-command.js'
import { RefAppProvider, SupportedAlgorithms } from '../../common/constants.js'
import { giveFlagInputErrorMessage } from '../../common/error-messages.js'
import { promptRequiredParameters } from '../../common/prompts.js'
import { INPUT_LIMIT, TOKEN_LIMIT, validateInputLength } from '../../common/validators.js'
import {
  AppsInformation,
  getAppMetadataToken,
  getAppName,
  getApps,
  getRedirectUri,
  getSupportedAppsInformation,
} from '../../helpers/app.js'
import { cloneWithDegit } from '../../helpers/degit.js'
import { addPrincipal, createToken, generateKeyPair, updatePolicies } from '../../helpers/token.js'
import { bffService } from '../../services/affinidi/bff-service.js'
import { vpAdapterService } from '../../services/affinidi/vp-adapter/service.js'
import { createAuth0Resources } from '../../services/generator/auth0.js'
import { assertEnvValuesWritable, configureAppEnvironment } from '../../services/generator/env-configurer.js'

const APPS_INFORMATION_GITHUB_LOCATION = 'samples/apps.json'
const APPS_GITHUB_LOCATION = 'affinidi/reference-app-affinidi-vault/samples'

type GenerateAppIo = {
  confirm: typeof confirm
  input: typeof input
  password: typeof password
  select: typeof select
  clone: typeof cloneWithDegit
}

export default class GenerateApp extends BaseCommand<typeof GenerateApp> {
  // The prompts and the sample code clone, the parts that need a terminal or git. Replaceable in tests.
  static io: GenerateAppIo = { confirm, input, password, select, clone: cloneWithDegit }

  static apps: AppsInformation
  static providers: string[] = []
  static frameworks: Map<string, string[]>
  static libraries: Map<string, string[]>
  static summary = 'Generates code samples that integrates Affinidi Login. Requires git'
  static examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> -p "../my-app" -f django -a affinidi',
    '<%= config.bin %> <%= command.id %> --path "../my-app" --framework django --provider affinidi --force',
  ]

  static flags = {
    provider: Flags.string({
      char: 'a',
      summary: 'Authentication provider for the sample app',
    }),
    framework: Flags.string({
      char: 'f',
      summary: 'Framework for the sample app',
    }),
    library: Flags.string({
      char: 'l',
      summary: 'Library for the sample app',
    }),
    path: Flags.string({
      char: 'p',
      summary: 'Relative or absolute path where sample app should be cloned into',
    }),
    force: Flags.boolean({
      summary: 'Override destination directory if exists',
    }),
  }

  async init() {
    GenerateApp.apps = await getApps(APPS_INFORMATION_GITHUB_LOCATION)
    const { providers, frameworks, libraries } = getSupportedAppsInformation(GenerateApp.apps)
    GenerateApp.providers = providers
    GenerateApp.frameworks = frameworks
    GenerateApp.libraries = libraries

    GenerateApp.flags.provider = Flags.string({
      char: 'a',
      summary: 'Authentication provider for the sample app',
      options: providers,
    })
  }

  public async run(): Promise<void> {
    try {
      const { flags } = await this.parse(GenerateApp)
      if (flags['no-input']) {
        if (!flags.provider) throw new CLIError(giveFlagInputErrorMessage('provider'))
        if (!flags.framework) throw new CLIError(giveFlagInputErrorMessage('framework'))
      }
      const provider =
        flags.provider ??
        (await GenerateApp.io.select({
          message: 'Select the provider for the sample app',
          choices: GenerateApp.providers.map((value) => ({
            name: value,
            value,
          })),
        }))

      // Make nextjs first option
      const frameworks = GenerateApp.frameworks.get(provider)!
      const nextJsIndex = frameworks.indexOf('nextjs')
      if (nextJsIndex > 0) {
        frameworks.unshift(frameworks.splice(nextJsIndex, 1)[0])
      }
      const framework =
        flags.framework ??
        (await GenerateApp.io.select({
          message: 'Select the framework for the sample app',
          choices: frameworks.map((value) => ({
            name: value,
            value,
          })),
        }))
      const library =
        flags.library ??
        (await GenerateApp.io.select({
          message: 'Select the library for the sample app',
          choices: GenerateApp.libraries.get(`${provider}-${framework}`)!.map((value) => ({
            name: value,
            value,
          })),
        }))

      const promptFlags = await promptRequiredParameters(['path'], flags)
      promptFlags.framework = framework
      promptFlags.provider = provider
      promptFlags.library = library

      const schema = z.object({
        path: z.string().max(INPUT_LIMIT),
        framework: z.string().max(INPUT_LIMIT),
        provider: z.string().max(INPUT_LIMIT),
        library: z.string().max(INPUT_LIMIT),
      })
      const validatedFlags = schema.parse(promptFlags)
      const appName = getAppName(framework, provider, library)

      ux.action.start('Generating sample app')

      await GenerateApp.io.clone(`${APPS_GITHUB_LOCATION}/${appName}`, validatedFlags.path, flags.force)
      // await cloneWithDegit(`${APPS_GITHUB_LOCATION}/${appName}#token-metadata`, validatedFlags.path, flags.force)

      ux.action.stop('Generated successfully!')

      if (!flags['no-input']) {
        const configureLogin = await GenerateApp.io.confirm({
          message: 'Automatically configure Affinidi Login?',
        })
        if (configureLogin) {
          ux.action.start('Fetching available login configurations')
          const configs = await vpAdapterService.listLoginConfigurations()
          ux.action.stop('Fetched successfully!')
          const choices = configs.configurations.map((config) => ({
            value: {
              id: config.configurationId,
              auth: config.auth,
            },
            name: `${config.name} [id: ${config.configurationId}]`,
          }))
          choices.unshift({
            value: {
              id: 'new-config',
              auth: undefined,
            },
            name: 'Create new login config',
          })
          const selectedConfig = await GenerateApp.io.select({
            message: 'Select a login configuration to use in your sample app',
            choices,
          })
          // Create a new login config
          if (selectedConfig.id === 'new-config') {
            const newConfigName = validateInputLength(
              await GenerateApp.io.input({
                message: `Enter a name for the login config`,
                default: `sample-login-config-${Math.random().toString(36).slice(2, 7)}`,
              }),
              INPUT_LIMIT,
            )
            ux.action.start('Creating login configuration')
            const redirectUri = getRedirectUri(GenerateApp.apps, appName)
            const createLoginConfigInput = {
              name: newConfigName,
              redirectUris: [redirectUri],
            }
            const createConfigOutput = await vpAdapterService.createLoginConfig(createLoginConfigInput)
            ux.action.stop('Created successfully!')
            // The client secret goes to the app's .env file, not to the terminal. It is saved straight away, so a
            // failure in a later step cannot lose it.
            const { clientId: newClientId, clientSecret: newClientSecret, issuer: newIssuer } = createConfigOutput.auth
            this.logJson({ loginConfig: { clientId: newClientId, issuer: newIssuer } })
            if (newClientSecret && newIssuer) {
              await this.saveSecrets(
                () =>
                  configureAppEnvironment(validatedFlags.path, {
                    clientId: newClientId,
                    clientSecret: newClientSecret,
                    issuer: newIssuer,
                  }),
                `Login configuration ${createConfigOutput.configurationId}`,
                `affinidi login delete-config -i ${createConfigOutput.configurationId}`,
              )
              this.warn(
                this.chalk.yellowBright.bold(
                  provider === RefAppProvider.AUTH0
                    ? "\nThe clientSecret is saved in the app's .env file until your Auth0 connection is set up with it. The .env file then gets the Auth0 client credentials instead. Keep the file private. You will not be able to view the secret again.\n"
                    : "\nThe clientSecret is saved in the app's .env file. Keep that file private. You will not be able to view the secret again.\n",
                ),
              )
            }
            selectedConfig.id = createConfigOutput.configurationId
            selectedConfig.auth = createConfigOutput.auth
          }

          let clientId = selectedConfig.auth.clientId
          let clientSecret = selectedConfig.auth.clientSecret
          let issuer = selectedConfig.auth.issuer
          let connectionName: string | undefined

          clientSecret ??= validateInputLength(
            await GenerateApp.io.password({
              message: "What is the login configuration's client secret?",
              mask: true,
            }),
            INPUT_LIMIT,
          )

          // Values the user typed are checked before anything is created with them, so a value .env cannot hold
          // does not leave an Auth0 application or a token behind. With Auth0 the Affinidi values go to the Auth0
          // connection instead of .env, so only the tenant URL is checked.
          if (provider !== RefAppProvider.AUTH0) assertEnvValuesWritable({ clientId, clientSecret, issuer })

          if (provider === RefAppProvider.AUTH0) {
            const domain = validateInputLength(
              await GenerateApp.io.input({ message: 'What is your Auth0 tenant URL?' }),
              INPUT_LIMIT,
            )
            assertEnvValuesWritable({ issuer: domain })
            const accessToken = validateInputLength(
              await GenerateApp.io.password({ message: 'What is your Auth0 access token?' }),
              TOKEN_LIMIT,
            )
            ux.action.start('Creating Auth0 resources')
            connectionName = `Affinidi-${framework}`
            const { auth0ClientId, auth0ClientSecret } = await createAuth0Resources(
              accessToken,
              domain,
              selectedConfig.auth.clientId,
              clientSecret,
              selectedConfig.auth.issuer,
              connectionName,
              {
                callbackUrl: GenerateApp.apps[appName].redirectUris.callbackUrl,
                logOutUrl: GenerateApp.apps[appName].redirectUris.logOutUrl!,
                webOriginUrl: GenerateApp.apps[appName].redirectUris.webOriginUrl!,
              },
            )
            clientId = auth0ClientId
            clientSecret = auth0ClientSecret
            issuer = domain
            ux.action.stop('Created successfully!')
          }

          const tokenMetadata = getAppMetadataToken(GenerateApp.apps, appName)
          let tokenParams
          if (tokenMetadata) {
            const configureToken = await GenerateApp.io.confirm({
              message:
                'Configure Personal Access Token to enable features like credential issuance and Affinidi Iota Framework?',
            })
            if (configureToken) {
              ux.action.start('Creating Personal Access Token and assigning app permissions on active project')
              const keypair = generateKeyPair(uuidv4(), SupportedAlgorithms.RS256)
              const jwks = keypair.jwks as JsonWebKeySetDto
              const tokenName = `sample-app-token-${Math.random().toString(36).slice(2, 7)}`
              const { id: projectId } = await bffService.getActiveProject()
              const token = await createToken(tokenName, SupportedAlgorithms.RS256, jwks)
              tokenParams = {
                projectId,
                tokenId: token.id,
                privateKey: keypair.privateKey as string,
              }
              // The private key goes to the app's .env file, not to the terminal. It is saved before the permission
              // steps, so a failure there cannot lose it.
              const savedTokenParams = tokenParams
              await this.saveSecrets(
                () =>
                  configureAppEnvironment(
                    validatedFlags.path,
                    { clientId, clientSecret, issuer, connectionName },
                    savedTokenParams,
                  ),
                `Personal Access Token ${token.id}`,
                `affinidi token delete-token -i ${token.id}`,
              )
              try {
                await addPrincipal(token.id)
                await updatePolicies(token.id, projectId, tokenMetadata.policy.actions, [`*:${projectId}:*`])
              } catch (error) {
                throw new CLIError(
                  `Personal Access Token ${token.id} was created and its private key saved to the app's .env file, ` +
                    `but its permissions on the active project could not be set: ${(error as Error).message}\n` +
                    `Delete it with \`affinidi token delete-token -i ${token.id}\` and run this command again.`,
                )
              }

              ux.action.stop('Created successfully!')
              this.logJson({ projectId: tokenParams.projectId, tokenId: tokenParams.tokenId })
              this.warn(
                this.chalk.yellowBright.bold(
                  "\nThe privateKey is saved in the app's .env file. Keep that file private. You will not be able to view the key again.\n",
                ),
              )
            }
          }
          await configureAppEnvironment(
            validatedFlags.path,
            {
              clientId,
              clientSecret,
              issuer,
              connectionName,
            },
            tokenParams,
          )
        }
      }
      this.log('\nPlease read the generated README for instructions on how to run your sample app\n')
    } catch (err: any) {
      if (!err?.oclif) throw new CLIError('Unexpected error while generating sample app')
      else throw new CLIError(err)
    }
  }

  // Saves secrets that cannot be shown again. If that fails, the error names what was created and how to remove it,
  // so the user can start over instead of being left with a credential nobody can see.
  private async saveSecrets(save: () => Promise<void>, created: string, removeCommand: string): Promise<void> {
    try {
      await save()
    } catch (error) {
      throw new CLIError(
        `${created} was created, but its secret could not be saved to the app's .env file: ${
          (error as Error).message
        }\n` + `The secret cannot be shown again. Remove it with \`${removeCommand}\` and run this command again.`,
      )
    }
  }
}
