import { spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { expect } from 'chai'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

describe('env-config', () => {
  it('does not load a .env file from the working directory', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'affinidi-env-'))
    try {
      fs.writeFileSync(path.join(cwd, '.env'), 'EXAMPLE_SETTING=from-dotenv\nAFFINIDI_CLI_ENVIRONMENT=dev\n')
      const module = path.join(repoRoot, 'src/services/env-config.ts')
      const script = `const m = await import(${JSON.stringify(
        module,
      )}); console.log(JSON.stringify({ example: process.env.EXAMPLE_SETTING ?? null, host: m.config.bffHost }))`
      const env = { ...process.env }
      delete env.EXAMPLE_SETTING
      delete env.AFFINIDI_CLI_ENVIRONMENT
      const res = spawnSync(
        process.execPath,
        [
          `--import=${pathToFileURL(path.join(repoRoot, 'node_modules/tsx/dist/esm/index.mjs')).href}`,
          '--input-type=module',
          '-e',
          script,
        ],
        {
          cwd,
          env,
          encoding: 'utf8',
        },
      )
      expect(res.status, res.stderr).to.equal(0)
      expect(JSON.parse(res.stdout.trim().split('\n').pop() ?? '')).to.deep.equal({
        example: null,
        host: 'https://api.portal.affinidi.com',
      })
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })
})
