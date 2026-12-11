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

// Fails closed: if the directory cannot be proven to be a private directory of the current user,
// nothing is written to it.
function ensureSecureDirectory(dir: string): void {
  let stat = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE })
    stat = fs.lstatSync(dir)
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new CredentialsStorageError(`${dir} must be a regular directory, not a symbolic link or file`)
  }
  if (isWindows) return
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new CredentialsStorageError(`${dir} is not owned by the current user`)
  }
  fs.chmodSync(dir, DIR_MODE)
}

export function createFallbackStore(cwd: string, configName: string): Conf<Credentials> {
  try {
    ensureSecureDirectory(cwd)
    // `Conf` defaults to mode 0o666 (subject to umask), which is readable by other local users.
    return new Conf<Credentials>({ configName, cwd, configFileMode: FILE_MODE })
  } catch (error) {
    if (error instanceof CredentialsStorageError) throw error
    throw new CredentialsStorageError(`Cannot create a private credentials directory at ${cwd}`, { cause: error })
  }
}

export class CredentialsVault {
  private warned = false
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

  // Tighten a file created by an earlier CLI version with default permissions.
  private restrictFallbackFile(): void {
    if (isWindows) return
    try {
      fs.chmodSync(this.fallbackPath, FILE_MODE)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new CredentialsStorageError(`Cannot restrict permissions of ${this.fallbackPath}`, { cause: error })
    }
  }

  private warnOnce(): void {
    if (this.warned) return
    this.warned = true
    const protection = isWindows ? 'protected by your user profile permissions' : 'owner-only permissions'
    console.warn(
      `Warning: the system keychain is unavailable. The session is stored in ${this.fallbackPath} (${protection}).`,
    )
  }

  async clear(): Promise<void> {
    try {
      this.keychain().deletePassword()
    } catch (error) {
      if (!this.hasFallbackFile()) return
      // Callers do not await clear() on error paths, so it must never reject.
      try {
        this.restrictFallbackFile()
        this.store.clear()
      } catch (clearError) {
        console.warn(`Warning: could not remove the stored session at ${this.fallbackPath}. Delete it manually.`)
      }
    }
  }

  async getSessionId(): Promise<string | null> {
    try {
      return this.keychain().getPassword()
    } catch (error) {
      if (!this.hasFallbackFile()) return null
      this.restrictFallbackFile()
      const sessionId = this.store.get('sessionId') ?? null
      if (sessionId) this.warnOnce()
      return sessionId
    }
  }

  async setSessionId(value: string): Promise<void> {
    try {
      this.keychain().setPassword(value)
    } catch (error) {
      // The store (and its directory check) is created before anything is written.
      const store = this.store
      this.warnOnce()
      store.set('sessionId', value)
      this.restrictFallbackFile()
    }
  }
}

const credentialsDir = path.join(os.homedir(), '.affinidi')

export const credentialsVault = new CredentialsVault(
  () => createFallbackStore(credentialsDir, config.credentialsFileName),
  path.join(credentialsDir, `${config.credentialsFileName}.json`),
)
