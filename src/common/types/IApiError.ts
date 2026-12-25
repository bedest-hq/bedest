/** One invalid input field of a 400 response [BUG-14]. */
export interface IApiErrorDetail {
  field: string;
  message: string;
}

/**
 * The body of every error response [BUG-14]: `error` is the HTTP reason
 * phrase (e.g. "Unauthorized"), `code` the stable identifier to branch on
 * and to translate (`EErrorCode`, or one of the application), `message` an
 * optional English explanation, `details` the invalid fields of a
 * validation error.
 */
export interface IApiError {
  error: string;
  code: string;
  message?: string;
  details?: IApiErrorDetail[];
  /** Present on 5xx responses: quote it when reporting a problem [FEAT-04]. */
  requestId?: string;
}
