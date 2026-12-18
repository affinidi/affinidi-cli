import { CLIError } from '@oclif/core/errors'
import axios from 'axios'
import chalk from 'chalk'
import { StatusCodes } from 'http-status-codes'

export const AuthTokenExpired = "Your session has expired. Please, run command 'affinidi start' and try again."
export const InvalidOrMissingAuthToken =
  "Your session token is invalid or missing. Please, run command 'affinidi start' and try again."
export const NoResponseFromServer =
  'Could not reach the Affinidi service. Please, check your network connection and try again.'

// eslint-disable-next-line  @typescript-eslint/no-explicit-any
const getCommonAPIErrorMessage = (response: any): string => {
  switch (response.status) {
    case StatusCodes.FORBIDDEN:
    case StatusCodes.UNAUTHORIZED:
      return "You are not authorized to perform this action\nPlease, make sure you are logged in by running command 'affinidi start'"
    case StatusCodes.NOT_FOUND:
      return 'The resource you are trying to access was not found\nPlease, check the entered resource identifier'
    case StatusCodes.TOO_MANY_REQUESTS:
      return 'Rate limit exceeded for the request. Please try again later.'
    case StatusCodes.BAD_REQUEST:
      switch (response.data?.name) {
        case 'NotSupportedError':
          return 'Action not supported\nUse flag --help to get details about command usage'
        default: {
          let message = 'Invalid input parameters'
          message +=
            '\nPlease, check the validity of entered values. Use flag --help to get details about input parameters.'
          const issues = response.data?.details
          if (issues && issues.length) {
            message += `\nIssues found:`
            issues.forEach((issue: { issue: string }) => {
              message += `\n- ${issue.issue}`
            })
          }
          return message
        }
      }
    case StatusCodes.CONFLICT:
      switch (response.data?.name) {
        case 'AlreadyExistsError':
          return 'The resource you are trying to create already exists\nPlease, make sure the resource identifier is unique'
        case 'QuotaExceededError':
          return `You have exceeded your quota.\nIf you think this is a mistake please contact customer support ${chalk.underline(
            'https://share.hsforms.com/1i-4HKZRXSsmENzXtPdIG4g8oa2v',
          )}.`
        default:
          return 'Conflicting action with the current state of your resources'
      }
    default:
      return `Unexpected error occurred\n
        ${
          response.data?.debugId || response.data?.traceId
            ? `\nDetails: ${JSON.stringify({
                debugId: response.data.debugId,
                traceId: response.data.traceId,
              })}`
            : ''
        }
        \nReport above error to ${chalk.underline('https://share.hsforms.com/1i-4HKZRXSsmENzXtPdIG4g8oa2v')}`
  }
}

type ServiceErrorBody = {
  name?: string
  message?: string
  details?: { issue: string }[]
  traceId?: string
  debugId?: string
  errorCodeStr?: string
  [field: string]: unknown
}
// `fromTdk` marks a response rebuilt from the TDK's SdkError, which keeps only some fields (see below).
type ServiceResponse = { status: number; data?: ServiceErrorBody; fromTdk?: boolean }
type TdkSdkError = Error & { httpStatusCode?: number; details?: { issue: string }[]; traceId?: string }

// The TDK clients wrap every error they do not retry in their own SdkError. It keeps the HTTP status and the
// name, message, details and traceId of the response body, but drops errorCodeStr and debugId. A missing
// status means no response was received.
const isTdkSdkError = (error: unknown): error is TdkSdkError => error instanceof Error && 'httpStatusCode' in error

/**
 * Returns the response a service error carries, so every client gets the same messages. Throws the network
 * message when no response was received, and rethrows anything that is not a service error.
 */
export function serviceErrorResponse(error: unknown): ServiceResponse {
  // The TDK clients load the CommonJS build of axios, so `instanceof AxiosError` misses their errors.
  if (axios.isAxiosError(error)) {
    // A network failure (DNS, refused connection, timeout, TLS) has no response. The code tells them apart.
    if (!error.response) {
      throw new CLIError(error.code ? `${NoResponseFromServer} (${error.code})` : NoResponseFromServer)
    }

    return error.response
  }

  if (isTdkSdkError(error)) {
    if (!error.httpStatusCode) throw new CLIError(NoResponseFromServer)
    const { name, message, details, traceId } = error
    return { status: error.httpStatusCode, data: { name, message, details, traceId }, fromTdk: true }
  }

  throw error
}

export function handleServiceError(error: any, serviceErrorMessageHandler?: (response: any) => string | null): never {
  if (error?.message === 'Session expired') {
    throw new Error(AuthTokenExpired)
  }

  handleServiceResponse(serviceErrorResponse(error), serviceErrorMessageHandler)
}

// Turns the response of a failed service call into the message the user sees.
export function handleServiceResponse(
  response: ServiceResponse,
  serviceErrorMessageHandler?: (response: ServiceResponse) => string | null,
): never {
  // A server error says nothing about the session, so the stored session is kept.
  if (response.data) {
    const { name, details, message, errorCodeStr } = response.data

    const isJwtExpired = name && name === 'InvalidJwtTokenError' && details?.some((err) => err.issue === 'jwt-expired')

    if (isJwtExpired) {
      throw new Error(AuthTokenExpired)
    }

    // The backend's own errors carry errorCodeStr and no name, for example its minimum CLI version check. The
    // TDK drops errorCodeStr, so a TDK 400 without a name shows the backend's message, as before.
    const isTdkBackendError = response.fromTdk && response.status === StatusCodes.BAD_REQUEST && !name
    if ((errorCodeStr === 'CLIVersionInvalid' || isTdkBackendError) && message) {
      throw new CLIError(message)
    }
  }

  throw new CLIError(
    serviceErrorMessageHandler
      ? serviceErrorMessageHandler(response) ?? getCommonAPIErrorMessage(response)
      : getCommonAPIErrorMessage(response),
  )
}
