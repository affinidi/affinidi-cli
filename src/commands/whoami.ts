import { ux } from '@oclif/core'
import { BaseCommand } from '../common/base-command.js'
import { bffService } from '../services/affinidi/bff-service.js'

// Bearer credentials of the current session. They are left out of the terminal output, where they end up in
// scrollback and logs, and stay in the --json result for scripts that use them.
export const HIDDEN_CREDENTIAL_FIELDS = ['sessionId', 'accessToken', 'projectScopedToken']

export class WhoAmI extends BaseCommand<typeof WhoAmI> {
  static summary = "Returns user's subject, projects, and token details from the current session."
  static description = 'The session ID, access token and project-scoped token are returned only with --json.'
  static examples = ['<%= config.bin %> <%= command.id %>', '<%= config.bin %> <%= command.id %> --json']

  public async run() {
    ux.action.start('Retrieving user data')
    const data = await bffService.whoami()
    ux.action.stop('Retrieved successfully!')
    if (!this.jsonEnabled()) {
      const shown = Object.fromEntries(
        Object.entries(data ?? {}).filter(([field]) => !HIDDEN_CREDENTIAL_FIELDS.includes(field)),
      )
      this.logJson(shown)
      this.log(`\n${HIDDEN_CREDENTIAL_FIELDS.join(', ')} are not shown. Use --json to include them.`)
    }

    return data
  }
}
