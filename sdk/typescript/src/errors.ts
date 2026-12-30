/**
 * 게이트웨이 또는 업스트림이 오류 응답을 반환했을 때 던지는 오류입니다.
 * 응답 본문이 계약 형식 `{error: {code, message}}`이면 code와 message를 채웁니다.
 */
export class SunsetGatewayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body?: unknown) {
    super(message);
    this.name = 'SunsetGatewayError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}
