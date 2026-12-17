import { HttpException, HttpStatus } from "@nestjs/common";

/**
 * MoySklad Loyalty API 1.0 error envelope: a non-2xx response carries
 * `errors[]` with a numeric `code` (spec: error, parameter, code,
 * error_message). Only 999 ("missing parameter") and 28001 ("member
 * verification required") are documented; everything else is our own
 * extension in the same shape.
 */
export const ERROR_MISSING_PARAMETER = 999;

export function loyaltyApiError(
  status: HttpStatus,
  code: number,
  error: string,
  errorMessage: string,
  parameter?: string,
): HttpException {
  const entry: Record<string, unknown> = { error, code, error_message: errorMessage };
  if (parameter) entry.parameter = parameter;
  return new HttpException({ errors: [entry] }, status);
}

export function missingParameter(parameter: string, errorMessage: string): HttpException {
  return loyaltyApiError(
    HttpStatus.BAD_REQUEST,
    ERROR_MISSING_PARAMETER,
    "Не указан обязательный параметр",
    errorMessage,
    parameter,
  );
}
