import type { ErrorCode } from "../shared/types.js";

export type ConfirmationOutcome = "approved" | "declined" | "unavailable";
export type ConfirmationState = "not_required" | ConfirmationOutcome;

/** Mutable slot filled in by an operation once a confirmation step has run. */
export interface ConfirmationTracker {
  state: ConfirmationState;
}

const STATUS_BY_CODE: Partial<Record<ErrorCode, number>> = {
  unauthorized: 401,
  method_not_allowed: 405,
  invalid_json: 400,
  invalid_request: 400,
  payload_too_large: 413,
  unknown_action: 404,
  not_found: 404,
  not_a_file: 400,
  not_a_directory: 400,
  file_exists: 409,
  file_too_large: 413,
  window_not_found: 404,
  kwin_unavailable: 500,
  input_unavailable: 500,
  exec_failed: 500,
  io_error: 500,
  internal_error: 500,
};

export class DaemonError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly denied: boolean;
  readonly confirmation?: ConfirmationOutcome;

  constructor(
    code: ErrorCode,
    message: string,
    options: { denied?: boolean; confirmation?: ConfirmationOutcome; httpStatus?: number } = {},
  ) {
    super(message);
    this.name = "DaemonError";
    this.code = code;
    this.denied = options.denied ?? true;
    this.confirmation = options.confirmation;
    this.httpStatus = options.httpStatus ?? STATUS_BY_CODE[code] ?? (this.denied ? 403 : 400);
  }
}
