import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

process.env.TS_NODE_PROJECT = resolve('tsconfig-test.json')
process.env.NODE_ENV = 'test'
// TODO remove or use carefully
process.env.AFFINIDI_CLI_ENVIRONMENT = 'local'
// END OF TODO remove or use carefully

// The update check would ask the npm registry for the latest version from a child process, which nock cannot see.
process.env.AFFINIDI_SKIP_NEW_VERSION_CHECK = 'true'

// Tests never use the developer's home folder, where the credentials fallback file and CLI settings live.
// Set before any source module loads, because they read the home folder when they load. Removed at exit.
const testHome = mkdtempSync(join(tmpdir(), 'affinidi-cli-test-home-'))
process.env.HOME = testHome
process.env.USERPROFILE = testHome
process.on('exit', () => rmSync(testHome, { recursive: true, force: true }))

global.oclif = global.oclif || {}
global.oclif.columns = 80
