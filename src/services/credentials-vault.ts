import fs from 'fs'
import os from 'os'
import path from 'path'
import { Entry } from '@napi-rs/keyring'
import Conf from 'conf'
import z from 'zod'
import { config } from './env-config.js'

const sessionIdSchema = z.string()
const credentialsSchema = z.object({
  sessionId: sessionIdSchema,
})
type Credentials = z.infer<typeof credentialsSchema>
const FILE_MODE = 0o600
const DIR_MODE = 0o700
const isWindows = process.platform === 'win32'
const account = 'Affinidi'
const service = 'sessionID (@affinidi/cli)'

// NOTE: `@napi-rs/keyring` manages credentials in the system's keychain.
//       On macOS the passwords are managed by the Keychain,
//       on Linux they are managed by the Secret Service API/libsecret,
//       and on Windows they are managed by the Credential Vault.
// NOTE: The `service`/`account` pair is kept identical to the one previously
//       used with `keytar`, so credentials already stored in the keychain
//       remain readable after the migration.
// NOTE: If the keychain backend is unavailable (e.g. `libsecret` is not
//       installed on Linux), CLI falls back to saving sessionId into a file.
interface KeychainEntry {
  getPassword(): string | null
  setPassword(value: string): void
  deletePassword(): unknown
}

function getKeychainEntry(): KeychainEntry {
  return new Entry(service, account)
}

export class CredentialsStorageError extends Error {
  cause?: unknown

  constructor(message: string, options?: { cause: unknown }) {
    super(message)
    this.name = 'CredentialsStorageError'
    if (options) this.cause = options.cause
  }
}

const LOGIN_AGAIN = 'Then run `affinidi start` again.'

// A symbolic-link directory (for example dotfiles managed by stow or chezmoi) is followed, and the real
// directory is validated. Fails closed: if it cannot be proven to be a directory owned by the current
// user, nothing is read from or written to it. Tightening its permissions is a separate step.
function ensureTrustedDirectory(dir: string): string {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  }
  const realDir = fs.realpathSync(dir)
  const stat = fs.statSync(realDir)
  if (!stat.isDirectory()) {
    throw new CredentialsStorageError(`${dir} must be a directory. ${LOGIN_AGAIN}`)
  }
  if (!isWindows && typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new CredentialsStorageError(`${realDir} is not owned by the current user. Fix its ownership. ${LOGIN_AGAIN}`)
  }
  return realDir
}

export function createFallbackStore(cwd: string, configName: string): Conf<Credentials> {
  const file = path.join(cwd, `${configName}.json`)
  try {
    ensureTrustedDirectory(cwd)
  } catch (error) {
    if (error instanceof CredentialsStorageError) throw error
    throw new CredentialsStorageError(`Cannot create a private credentials directory at ${cwd}`, { cause: error })
  }
  try {
    // `Conf` defaults to mode 0o666 (subject to umask), which is readable by other local users.
    // Its constructor reads and parses the file, so a corrupt file fails here.
    return new Conf<Credentials>({ configName, cwd, configFileMode: FILE_MODE })
  } catch (error) {
    throw new CredentialsStorageError(`${file} could not be read (it may be corrupt). Delete it. ${LOGIN_AGAIN}`, {
      cause: error,
    })
  }
}

export class CredentialsVault {
  private readonly warnings = new Set<string>()
  private fallbackStore?: Conf<Credentials>

  // The store is created lazily so the directory only appears when the fallback is used.
  constructor(
    private readonly createStore: () => Conf<Credentials>,
    private readonly fallbackPath: string,
    private readonly keychain: () => KeychainEntry = getKeychainEntry,
  ) {}

  private get store(): Conf<Credentials> {
    this.fallbackStore ??= this.createStore()
    return this.fallbackStore
  }

  private hasFallbackFile(): boolean {
    return fs.existsSync(this.fallbackPath)
  }

  private warn(message: string): void {
    if (this.warnings.has(message)) return
    this.warnings.add(message)
    console.warn(`Warning: ${message}`)
  }

  // Runs a permission-tightening step where failure should not stop a read.
  private bestEffort(step: () => void): void {
    try {
      step()
    } catch (error) {
      if (!(error instanceof CredentialsStorageError)) throw error
      this.warn(error.message)
    }
  }

  // The file must be a regular file owned by the current user. It is inspected with lstat, so it is
  // checked before the store is created (creating the store reads the file) and nothing behind a
  // symbolic link is ever read, written or changed. A missing file is fine.
  private assertTrustedFile(): void {
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(this.fallbackPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new CredentialsStorageError(`Cannot inspect ${this.fallbackPath}. ${LOGIN_AGAIN}`, { cause: error })
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CredentialsStorageError(
        `${this.fallbackPath} must be a regular file, not a symbolic link. Remove it. ${LOGIN_AGAIN}`,
      )
    }
    if (!isWindows && typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new CredentialsStorageError(
        `${this.fallbackPath} is not owned by the current user. Remove it. ${LOGIN_AGAIN}`,
      )
    }
  }

  // Tighten a directory created by an earlier CLI version with default permissions.
  private tightenDirectory(): void {
    if (isWindows) return
    const dir = path.dirname(this.fallbackPath)
    try {
      const realDir = fs.realpathSync(dir)
      // Only the group and other permission bits (the lowest six) matter here.
      if (fs.statSync(realDir).mode % 0o100 !== 0) fs.chmodSync(realDir, DIR_MODE)
    } catch (error) {
      throw new CredentialsStorageError(`Cannot restrict permissions of ${dir}. ${LOGIN_AGAIN}`, { cause: error })
    }
  }

  // Tighten a file created by an earlier CLI version with default permissions.
  private tightenFileMode(): void {
    if (isWindows) return
    try {
      fs.chmodSync(this.fallbackPath, FILE_MODE)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new CredentialsStorageError(
        `Cannot restrict permissions of ${this.fallbackPath}. Delete it. ${LOGIN_AGAIN}`,
        { cause: error },
      )
    }
  }

  async clear(): Promise<void> {
    try {
      this.keychain().deletePassword()
    } catch (error) {
      if (!this.hasFallbackFile()) return
      // Callers do not await clear() on error paths, so it must never reject.
      try {
        this.assertTrustedFile()
        const store = this.store
        this.tightenFileMode()
        store.clear()
      } catch (clearError) {
        this.warn(`could not remove the stored session at ${this.fallbackPath}. Delete it manually.`)
      }
    }
  }

  async getSessionId(): Promise<string | null> {
    try {
      return this.keychain().getPassword()
    } catch (error) {
      if (!this.hasFallbackFile()) return null
      // Reads must not lock the user out. A directory or file that cannot be trusted is skipped (the user
      // logs in again); one whose permissions merely cannot be tightened is still read, with a warning.
      try {
        this.assertTrustedFile()
        const store = this.store
        this.bestEffort(() => this.tightenDirectory())
        this.bestEffort(() => this.tightenFileMode())
        return store.get('sessionId') ?? null
      } catch (readError) {
        this.warn(`ignoring the stored session: ${readError instanceof Error ? readError.message : 'unreadable'}`)
        return null
      }
    }
  }

  async setSessionId(value: string): Promise<void> {
    try {
      this.keychain().setPassword(value)
    } catch (error) {
      // Writes fail closed: the file and directory are validated and tightened before anything is written.
      this.assertTrustedFile()
      const store = this.store
      this.tightenDirectory()
      this.tightenFileMode()
      const protection = isWindows ? 'protected by your user profile permissions' : 'owner-only permissions'
      this.warn(`the system keychain is unavailable. The session is stored in ${this.fallbackPath} (${protection}).`)
      store.set('sessionId', value)
      this.tightenFileMode()
    }
  }
}

const credentialsDir = path.join(os.homedir(), '.affinidi')

export const credentialsVault = new CredentialsVault(
  () => createFallbackStore(credentialsDir, config.credentialsFileName),
  path.join(credentialsDir, `${config.credentialsFileName}.json`),
)
