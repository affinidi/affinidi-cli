import { createRequire } from 'module'
import { CreateProjectInput, ProjectDto, UpdateProjectInput } from '@affinidi-tdk/iam-client'
import { CLIError } from '@oclif/core/errors'
import axios, { AxiosError, RawAxiosRequestHeaders } from 'axios'
import { StatusCodes } from 'http-status-codes'
import { KeyLike, generateKeyPair } from 'jose'
import { BFFAuthProvider } from './auth/bff-auth-provider.js'
import { AuthProvider } from './auth/types.js'
import { StatsProjectResourceLimit, StatsResponseOutput } from './bff-service.types.js'
import { handleServiceError } from './errors.js'
import { ConsoleLoggerAdapter } from './logger/console-logger-adapter.js'
import { LoggerAdapter } from './logger/logger-adapter.js'
import { LoginProviders, ServiceResourceIds, SupportedAlgorithms } from '../../common/constants.js'
import { credentialsVault } from '../credentials-vault.js'
import { config } from '../env-config.js'

const require = createRequire(import.meta.url)
const pkg = require('../../../package.json')

export const instance = axios.create({
  baseURL: config.bffHost,
})

export async function getBFFHeaders(): Promise<RawAxiosRequestHeaders> {
  const sessionId = await credentialsVault.getSessionId()
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'Accept-Encoding': 'gzip, deflate, br',
    Cookie: `${config.bffCookieName}=${sessionId}`,
    'affinidi-cli-version': pkg.version,
  }
}

export class BFFService {
  private readonly logger: LoggerAdapter
  public readonly authProvider: AuthProvider

  constructor() {
    this.logger = new ConsoleLoggerAdapter(config.logLevel)
    this.authProvider = new BFFAuthProvider({
      logger: this.logger,
    })
  }

  public async login(provider?: LoginProviders): Promise<string> {
    const { privateKey, publicKey } = await this.generateKeyPair()
    return this.authProvider.authenticate({ privateKey, publicKey, provider })
  }

  // The local session is removed even when the server call fails, so logging out never leaves it behind.
  // The failure is still reported, because the session may remain valid on the server.
  public async logout(): Promise<void> {
    const headers = await getBFFHeaders()
    try {
      await instance.post('/api/auth/logout', {}, { headers })
    } catch (error) {
      await credentialsVault.clear()
      // The server no longer accepts the session (expired or revoked), so the logout is complete.
      const status = axios.isAxiosError(error) ? error.response?.status : undefined
      if (status === StatusCodes.UNAUTHORIZED || status === StatusCodes.FORBIDDEN) return

      try {
        handleServiceError(error)
      } catch (serviceError) {
        throw new CLIError(
          // The service also fails like this for a session it no longer knows, so it may already have ended.
          'You are logged out on this machine, but the Affinidi service did not confirm that the session ended. ' +
            'If it was still active, it expires on its own.\n' +
            (serviceError as Error).message,
        )
      }
    }
    await credentialsVault.clear()
  }

  public async whoami(): Promise<any> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.get('/api/whoami', { headers })
      return res.data
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async postAuthUrl(publicKey: string, provider?: LoginProviders): Promise<URL> {
    try {
      const response = await instance.post<{ authUrl: string }>(
        '/api/auth/url',
        { publicKey, uxClient: config.bffUxClient, ...(provider ? { provider } : {}) },
        { headers: await getBFFHeaders() },
      )
      return new URL(response.data.authUrl)
    } catch (error) {
      handleServiceError(error)
    }
  }

  /**
   * Collects the session of a browser login with its state and the one-time exchange code from the login callback.
   * The code goes in a header rather than the URL, so it stays out of access logs.
   */
  public async getSessionId(state: string, exchangeCode: string): Promise<string> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.get('/api/session-id', {
        params: { state },
        headers: { ...headers, 'affinidi-exchange-code': exchangeCode },
      })
      return res.data.sessionId
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async getProjects(): Promise<ProjectDto[]> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.get('/api/projects', { headers })
      return res.data as ProjectDto[]
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async createProject(projectInput: CreateProjectInput): Promise<ProjectDto> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.post('/api/project', projectInput, { headers })
      return res.data as ProjectDto
    } catch (error) {
      if (error instanceof AxiosError && error.response?.data?.errorCodeStr === 'ProjectCreation') {
        const projectsLimit = await this.getActiveProjectLimits(ServiceResourceIds.IAM_PROJECTS)

        throw new CLIError(
          `You can create a maximum of ${projectsLimit} projects. For any further queries reach out to our Customer support.`,
        )
      }

      handleServiceError(error)
    }
  }

  public async updateProject(id: string, projectInput: UpdateProjectInput): Promise<ProjectDto> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.patch(`/api/project/${id}`, projectInput, { headers })
      return res.data as ProjectDto
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async getActiveProjectLimits(resourceId?: string): Promise<number | StatsProjectResourceLimit[] | undefined> {
    try {
      const stats = await this.stats()
      const limits = stats.projects[0].limits

      if (resourceId) {
        return limits.find((limit: StatsProjectResourceLimit) => limit.resourceId === resourceId)?.initialValue
      }

      return limits
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async stats(): Promise<StatsResponseOutput> {
    const headers = await getBFFHeaders()
    try {
      const project = await this.getActiveProject()

      const res = await instance.get(`/api/stats/${project.id}`, { headers })
      return res.data
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async getActiveProject(): Promise<ProjectDto> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.get('/api/project', { headers })
      return res.data as ProjectDto
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async setSessionActiveProject(projectId: string): Promise<string> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.post('/api/projects/active', { projectId }, { headers })
      return res.data.projectId as string
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async exportLoginConfigs(ids: string[]): Promise<any> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.post('/api/login/export-login-configs', { ids }, { headers })
      return res.data as any
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async importLoginConfigs(data: any): Promise<any> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.post('/api/login/import-login-configs', { data }, { headers })
      return res.data as any
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async exportGroups(groupNames: string[]): Promise<any> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.post('/api/login/export-user-groups', { groupNames }, { headers })
      return res.data as any
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async importGroups(data: any): Promise<any> {
    const headers = await getBFFHeaders()
    try {
      const res = await instance.post('/api/login/import-user-groups', { data }, { headers })
      return res.data as any
    } catch (error) {
      handleServiceError(error)
    }
  }

  public async generateKeyPair(): Promise<{ publicKey: KeyLike; privateKey: KeyLike }> {
    const { publicKey, privateKey } = await generateKeyPair(SupportedAlgorithms.RS256)
    return { publicKey, privateKey }
  }
}

export const bffService = new BFFService()
