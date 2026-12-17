import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

process.env.TS_NODE_PROJECT = resolve('tsconfig-test.json')
process.env.NODE_ENV = 'test'
// TODO remove or use carefully
process.env.AFFINIDI_CLI_ENVIRONMENT = 'local'
// END OF TODO remove or use carefully

// Tests never use the developer's home folder, where the credentials fallback file and CLI settings live.
// Set before any source module loads, because they read the home folder when they load.
process.env.HOME = mkdtempSync(join(tmpdir(), 'affinidi-cli-test-home-'))
process.env.USERPROFILE = process.env.HOME

global.oclif = global.oclif || {}
global.oclif.columns = 80
