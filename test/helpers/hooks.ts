import { createRequire } from 'module'
import nock from 'nock'

export const TEST_SESSION_ID = 'test-session-id'

// Commands run through @oclif/test load their own copy of the source modules, so stubbing the
// credentialsVault object that a test imports does not reach them. The keychain binding is a single module
// shared by every copy, so it is replaced here, before any source module loads: no test can read or change the
// developer's real keychain, and every copy sees the same fake session. The class is replaced, not only its
// methods, because on a host without a keychain service the real constructor throws.
let fakeKeychain: string | null = TEST_SESSION_ID

class FakeKeychainEntry {
  getPassword(): string | null {
    return fakeKeychain
  }

  setPassword(value: string): void {
    fakeKeychain = value
  }

  deletePassword(): boolean {
    fakeKeychain = null
    return true
  }
}

const keyring = createRequire(import.meta.url)('@napi-rs/keyring')

// A guard: anything that still holds the real class fails the run instead of reading the keychain. The vault
// falls back to its file on keychain errors, so calls are counted and reported after all tests.
let realKeychainCalls = 0
for (const method of ['getPassword', 'setPassword', 'deletePassword']) {
  keyring.Entry.prototype[method] = () => {
    realKeychainCalls++
    throw new Error('a test reached the real keychain')
  }
}

keyring.Entry = FakeKeychainEntry

// Local servers that tests start themselves. `localhost` stays blocked: it is the backend host in tests.
const isLoopback = (host: string) => /^(127\.0\.0\.1|\[?::1\]?)(:\d+)?$/.test(host)

// Applied before every test in every file. Tests never reach a real server; only nock interceptors and local
// servers answer.
export const mochaHooks = {
  afterAll() {
    if (realKeychainCalls > 0) throw new Error(`Tests reached the real keychain ${realKeychainCalls} time(s)`)
  },
  beforeEach() {
    fakeKeychain = TEST_SESSION_ID
    nock.disableNetConnect()
    nock.enableNetConnect(isLoopback)
  },
}
