// 공통 오류 형식: { error: { code, message } }

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message: string, code = 'BAD_REQUEST') =>
  new ApiError(400, code, message);
export const unauthorized = (message = '인증이 필요합니다.', code = 'UNAUTHORIZED') =>
  new ApiError(401, code, message);
export const forbidden = (message = '권한이 없습니다.', code = 'FORBIDDEN') =>
  new ApiError(403, code, message);
export const notFound = (message = '찾을 수 없습니다.') =>
  new ApiError(404, 'NOT_FOUND', message);
export const conflict = (message: string) => new ApiError(409, 'CONFLICT', message);
