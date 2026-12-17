import { readFile } from 'fs/promises'
import { TokenEndpointAuthMethod, CreateLoginConfigurationOutput } from '@affinidi-tdk/login-configuration-client'
import { input } from '@inquirer/prompts'
import { Flags, ux } from '@oclif/core'
import { CLIError } from '@oclif/core/errors'
import z from 'zod'
import { BaseCommand } from '../../common/base-command.js'
import { IdTokenClaimFormats } from '../../common/constants.js'
import { giveFlagInputErrorMessage } from '../../common/error-messages.js'
import { INPUT_LIMIT, validateInputLength } from '../../common/validators.js'
import { bffService } from '../../services/affinidi/bff-service.js'

export class ImportLoginConfigs extends BaseCommand<typeof ImportLoginConfigs> {
  static summary = 'Import login configurations in your active project'
  static examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --path "../my-configs.json"',
  ]

  static flags = {
    path: Flags.string({
      char: 'p',
      summary: 'Path to file with configurations that should be imported',
    }),
  }

  public async run(): Promise<{ configurations: CreateLoginConfigurationOutput[] }> {
    const { flags } = await this.parse(ImportLoginConfigs)

    if (flags['no-input']) {
      if (!flags.path) throw new CLIError(giveFlagInputErrorMessage('path'))
    }

    const path =
      flags.path ??
      validateInputLength(
        await input({ message: 'Enter path to file with login configurations to import' }),
        INPUT_LIMIT,
      )

    const rawData = await readFile(path, 'utf8')
    const rawDataJson = JSON.parse(rawData)

    // Mirrors the login configuration input of the API. Fields outside it are dropped before sending.
    // The fields added with it also accept null, as the file passed them through unchecked before.
    const configSchema = z.object({
      name: z.string().min(1).max(INPUT_LIMIT),
      description: z.string().max(INPUT_LIMIT).nullish(),
      redirectUris: z.string().max(INPUT_LIMIT).url().array(),
      postLogoutRedirectUris: z.string().max(INPUT_LIMIT).url().array().nullish(),
      vpDefinition: z.string().nullish(),
      presentationDefinition: z.object({}).passthrough().optional(),
      idTokenMapping: z
        .object({
          sourceField: z.string(),
          idTokenClaim: z.string(),
          inputDescriptorId: z.string().nullish(),
        })
        .array()
        .optional(),
      claimFormat: z.nativeEnum(IdTokenClaimFormats).optional(),
      clientMetadata: z
        .object({
          name: z.string().max(INPUT_LIMIT),
          origin: z.string().max(INPUT_LIMIT),
          logo: z.string().max(INPUT_LIMIT),
        })
        .optional(),
      failOnMappingConflict: z.boolean().nullish(),
      scope: z.string().max(INPUT_LIMIT).nullish(),
      tokenEndpointAuthMethod: z.nativeEnum(TokenEndpointAuthMethod).optional(),
    })

    const configsSchema = z.array(configSchema)
    const configurations = configsSchema.parse(rawDataJson.data?.configurations)

    ux.action.start('Importing login configurations')
    const importLoginConfigOutput = await bffService.importLoginConfigs({ configurations })
    ux.action.stop('Imported successfully!')

    this.warn(
      this.chalk.red.bold('Please save the clientSecret somewhere safe. You will not be able to view it again.'),
    )

    if (!this.jsonEnabled()) this.logJson(importLoginConfigOutput)
    return importLoginConfigOutput
  }
}
