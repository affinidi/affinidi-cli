import { Config } from '@oclif/core'
import { runCommand } from '@oclif/test'
import { expect } from 'chai'
import nock from 'nock'
import { z } from 'zod'
import { CreateToken } from '../../src/commands/token/create-token.js'
import { config } from '../../src/services/env-config.js'

// A syntactically valid 8-4-4-4-12 hex ID that is not an RFC-style UUID (version and variant are invalid).
const NON_RFC_ID = '12345678-1234-1234-1234-123456789012'

describe('input validation', () => {
  describe('error output', () => {
    it('keeps our own messages as written (no forced capital letter)', async () => {
      const schema = z.object({ 'public-key-file': z.string().optional() }).refine((d) => !!d['public-key-file'], {
        message: 'public-key-file is required when auto-generate-key is false',
        path: ['public-key-file'],
      })
      const result = schema.safeParse({})
      if (result.success) throw new Error('expected the schema to fail')

      const command = new CreateToken([], await Config.load(process.cwd()))
      let message = ''
      // `catch` is protected; this runs the real error formatting used by every command.
      await (command as unknown as { catch(e: Error): Promise<void> }).catch(result.error).catch((e: Error) => {
        message = e.message
      })

      expect(message).to.contain('Validation errors found')
      expect(message).to.contain('- public-key-file is required when auto-generate-key is false')
      expect(message).to.not.contain('Public-key-file')
    })
  })

  describe('ID inputs', () => {
    afterEach(() => nock.cleanAll())

    it('accepts any 8-4-4-4-12 hex ID, not only RFC-style UUIDs', async () => {
      const scope = nock(`${config.bffHost}/iam`).get(`/v1/tokens/${NON_RFC_ID}`).reply(404, { message: 'not found' })
      const { error } = await runCommand(['token:get-token', `--token-id=${NON_RFC_ID}`, '--no-input'])
      // The ID passed validation and reached the request; the later failure is not a validation error.
      expect(scope.isDone()).to.equal(true)
      expect(error?.message ?? '').to.not.contain('Validation errors found')
    })

    it('rejects a malformed ID with a validation error that matches the help text', async () => {
      const { error } = await runCommand(['token:get-token', '--token-id=not-an-id', '--no-input'])
      expect(error?.message).to.contain('Validation errors found')
      expect(error?.message).to.contain('Invalid uuid')
    })
  })
})
