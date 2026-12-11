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
    await makeVault().getSessionId() // a later process only reading must stay silent
    expect(warnings).to.have.length(1)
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

  it('follows a symbolic-link directory owned by the user (dotfile managers)', async () => {
    const target = path.join(root, 'dotfiles-affinidi')
    fs.mkdirSync(target, { mode: 0o755 })
    fs.symlinkSync(target, dir)

    await makeVault().setSessionId('fake-session')

    expect(mode(path.join(target, `${NAME}.json`))).to.equal(0o600)
    expect(mode(target)).to.equal(0o700)
    expect(await makeVault().getSessionId()).to.equal('fake-session')
  })

  describe('with a symbolic-link credentials file', () => {
    let target: string

    beforeEach(() => {
      fs.mkdirSync(dir, { mode: 0o700 })
      target = path.join(root, 'outside.json')
      fs.writeFileSync(target, '{"sessionId":"outside"}')
      fs.chmodSync(target, 0o644)
      fs.symlinkSync(target, file)
    })

    it('refuses to write through it and leaves the target untouched', async () => {
      let error: unknown
      await makeVault()
        .setSessionId('fake-session')
        .catch((e) => (error = e))

      expect(error).to.be.instanceOf(CredentialsStorageError)
      expect(fs.readFileSync(target, 'utf8')).to.equal('{"sessionId":"outside"}')
      expect(mode(target)).to.equal(0o644)
    })

    it('does not read it, and does not change the target', async () => {
      expect(await makeVault().getSessionId()).to.equal(null)
      expect(mode(target)).to.equal(0o644)
    })

    it('rejects it before the file is parsed (a non-JSON target must not be parsed)', async () => {
      fs.writeFileSync(target, 'not json')
      expect(await makeVault().getSessionId()).to.equal(null)
      // A parse attempt would report a corrupt file; the trust check must report the link instead.
      expect(warnings.join('\n')).to.contain('regular file')
      expect(warnings.join('\n')).to.not.contain('corrupt')
    })

    it('clear never rejects and does not change the target', async () => {
      await makeVault().clear()
      expect(warnings.join('\n')).to.contain('could not remove')
      expect(mode(target)).to.equal(0o644)
      expect(fs.readFileSync(target, 'utf8')).to.equal('{"sessionId":"outside"}')
    })
  })

  describe('when permissions cannot be tightened or the owner differs', () => {
    const originalChmod = fs.chmodSync
    const originalGetuid = process.getuid

    afterEach(() => {
      fs.chmodSync = originalChmod
      process.getuid = originalGetuid
    })

    beforeEach(() => {
      fs.mkdirSync(dir, { mode: 0o700 })
      fs.writeFileSync(file, '{"sessionId":"existing"}')
      fs.chmodSync(file, 0o644)
    })

    it('still returns the session on read when chmod fails, with a warning', async () => {
      fs.chmodSync = (): void => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      expect(await makeVault().getSessionId()).to.equal('existing')
      expect(warnings.join('\n')).to.contain('Cannot restrict permissions')
    })

    it('fails closed on write when chmod fails', async () => {
      fs.chmodSync = (): void => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      let error: unknown
      await makeVault()
        .setSessionId('new')
        .catch((e) => (error = e))
      expect(error).to.be.instanceOf(CredentialsStorageError)
      expect(fs.readFileSync(file, 'utf8')).to.equal('{"sessionId":"existing"}')
    })

    it('still returns the session on read when the directory cannot be tightened, and fails closed on write', async () => {
      originalChmod(dir, 0o755)
      fs.chmodSync = (): void => {
        throw Object.assign(new Error('EROFS'), { code: 'EROFS' })
      }
      expect(await makeVault().getSessionId()).to.equal('existing')
      expect(warnings.join('\n')).to.contain(`Cannot restrict permissions of ${dir}`)

      let error: unknown
      await makeVault()
        .setSessionId('new')
        .catch((e) => (error = e))
      expect(error).to.be.instanceOf(CredentialsStorageError)
      expect(fs.readFileSync(file, 'utf8')).to.equal('{"sessionId":"existing"}')
    })

    it('ignores a session file owned by someone else on read, and refuses to write', async () => {
      const uid = fs.statSync(file).uid
      process.getuid = () => uid + 1

      expect(await makeVault().getSessionId()).to.equal(null)
      // The message must name the file; the directory message names only the directory.
      expect(warnings.join('\n')).to.contain(`${NAME}.json is not owned by the current user`)

      let error: unknown
      await makeVault()
        .setSessionId('new')
        .catch((e) => (error = e))
      expect(error).to.be.instanceOf(CredentialsStorageError)
      expect((error as Error).message).to.contain(`${NAME}.json is not owned by the current user`)
      expect(fs.readFileSync(file, 'utf8')).to.equal('{"sessionId":"existing"}')
    })
  })

  it('reports a corrupt session file as such, with the next step, not as a directory problem', async () => {
    fs.mkdirSync(dir, { mode: 0o700 })
    fs.writeFileSync(file, '{"sessionId":')

    expect(await makeVault().getSessionId()).to.equal(null)
    expect(warnings.join('\n')).to.contain('could not be read')
    expect(warnings.join('\n')).to.contain('affinidi start')
    expect(warnings.join('\n')).to.not.contain('credentials directory')

    let error: unknown
    await makeVault()
      .setSessionId('new')
      .catch((e) => (error = e))
    expect(error).to.be.instanceOf(CredentialsStorageError)
    expect((error as Error).message).to.contain('could not be read')
    expect((error as Error).message).to.contain('affinidi start')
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
