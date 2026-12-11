import fs from 'fs'
import os from 'os'
import path from 'path'
import { expect } from 'chai'
import { CredentialsStorageError, CredentialsVault, createFallbackStore } from '../../src/services/credentials-vault.js'

const isPosix = process.platform !== 'win32'
const mode = (p: string) => fs.statSync(p).mode % 0o1000
const NAME = 'credentials-test'

const brokenKeychain = () => ({
  getPassword: (): string | null => {
    throw new Error('keychain unavailable')
  },
  setPassword: (): void => {
    throw new Error('keychain unavailable')
  },
  deletePassword: (): void => {
    throw new Error('keychain unavailable')
  },
})

describe('credentials vault file fallback', function () {
  if (!isPosix) return

  let root: string
  let dir: string
  let file: string
  let warnings: string[]
  const originalWarn = console.warn

  const makeVault = () => new CredentialsVault(() => createFallbackStore(dir, NAME), file, brokenKeychain)

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'affinidi-vault-'))
    dir = path.join(root, '.affinidi')
    file = path.join(dir, `${NAME}.json`)
    warnings = []
    console.warn = (msg: string) => void warnings.push(String(msg))
  })

  afterEach(() => {
    console.warn = originalWarn
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('stores the session in a 0600 file inside a 0700 directory, even with an open umask', async () => {
    const previous = process.umask(0o000)
    try {
      await makeVault().setSessionId('fake-session')
    } finally {
      process.umask(previous)
    }
    expect(mode(dir)).to.equal(0o700)
    expect(mode(file)).to.equal(0o600)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).to.deep.equal({ sessionId: 'fake-session' })
  })

  it('creates the file 0600 at write time, before any chmod could run', () => {
    const previous = process.umask(0o000)
    try {
      const store = createFallbackStore(dir, NAME)
      store.set('sessionId', 'fake-session')
      expect(mode(store.path)).to.equal(0o600)
    } finally {
      process.umask(previous)
    }
  })

  it('warns once that the keychain was bypassed', async () => {
    const vault = makeVault()
    await vault.setSessionId('secret-value-123')
    await vault.setSessionId('secret-value-456')
    expect(warnings).to.have.length(1)
    expect(warnings[0]).to.contain('keychain is unavailable')
    expect(warnings[0]).to.not.contain('secret-value') // never prints the session value itself
  })

  it('reads the session back from the fallback file', async () => {
    const vault = makeVault()
    await vault.setSessionId('fake-session')
    expect(await makeVault().getSessionId()).to.equal('fake-session')
  })

  it('does not create the directory when reading or clearing with nothing stored', async () => {
    const vault = makeVault()
    expect(await vault.getSessionId()).to.equal(null)
    await vault.clear()
    expect(fs.existsSync(dir)).to.equal(false)
  })

  it('tightens a directory and file left world-readable by an earlier version', async () => {
    fs.mkdirSync(dir, { mode: 0o755 })
    fs.writeFileSync(file, '{"sessionId":"old"}')
    fs.chmodSync(file, 0o644)
    fs.chmodSync(dir, 0o755)

    expect(await makeVault().getSessionId()).to.equal('old')
    expect(mode(file)).to.equal(0o600)

    await makeVault().setSessionId('new')
    expect(mode(dir)).to.equal(0o700)
    expect(mode(file)).to.equal(0o600)
  })

  it('clear removes the stored session', async () => {
    const vault = makeVault()
    await vault.setSessionId('fake-session')
    await vault.clear()
    expect(await makeVault().getSessionId()).to.equal(null)
  })

  it('refuses to store the session when the directory is a symbolic link', async () => {
    const target = path.join(root, 'elsewhere')
    fs.mkdirSync(target, { mode: 0o755 })
    fs.symlinkSync(target, dir)

    let error: unknown
    await makeVault()
      .setSessionId('fake-session')
      .catch((e) => (error = e))

    expect(error).to.be.instanceOf(CredentialsStorageError)
    expect(fs.readdirSync(target)).to.deep.equal([])
    expect(mode(target)).to.equal(0o755) // the symlink target is not modified either
  })

  it('clear never rejects, even when the fallback cannot be secured', async () => {
    const target = path.join(root, 'elsewhere')
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, `${NAME}.json`), '{"sessionId":"x"}')
    fs.symlinkSync(target, dir)

    await makeVault().clear()
    expect(warnings.join('\n')).to.contain('could not remove')
  })

  it('does not touch the fallback when the keychain works', async () => {
    let stored: string | null = null
    const vault = new CredentialsVault(
      () => createFallbackStore(dir, NAME),
      file,
      () => ({
        getPassword: () => stored,
        setPassword: (v: string) => void (stored = v),
        deletePassword: () => void (stored = null),
      }),
    )
    await vault.setSessionId('fake-session')
    expect(await vault.getSessionId()).to.equal('fake-session')
    expect(fs.existsSync(dir)).to.equal(false)
    expect(warnings).to.have.length(0)
  })
})
