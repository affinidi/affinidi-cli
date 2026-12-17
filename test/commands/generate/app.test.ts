import { expect } from 'chai'
import GenerateApp from '../../../src/commands/generate/app.js'

type SaveSecrets = (save: () => Promise<void>, created: string, removeCommand: string) => Promise<void>
const saveSecrets = (GenerateApp.prototype as unknown as { saveSecrets: SaveSecrets }).saveSecrets

describe('generate app: saving secrets', () => {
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
