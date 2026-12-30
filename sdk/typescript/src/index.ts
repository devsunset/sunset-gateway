export { SunsetGatewayClient } from './client.js';
export type {
  SunsetGatewayClientOptions,
  RequestOptions,
  SessionResult,
  UploadFileInput,
  UploadOptions,
  DownloadResult,
} from './client.js';
export {
  ENCRYPTED_CONTENT_TYPE,
  COMPRESSION_THRESHOLD_BYTES,
  buildRequestAad,
  buildResponseAad,
  bytesToBase64Url,
  base64UrlToBytes,
  importEncryptionKey,
  encryptBodyV2,
  decryptBodyV2,
  decryptBodyV2ToString,
  encryptFields,
  gzipCompress,
  gzipDecompress,
  // v1 base64 JSON 봉투 — 호환용 deprecated. 기본 경로는 v2입니다.
  encryptBody,
  decryptBody,
} from './crypto.js';
export type {
  CompressOption,
  EncryptionContext,
  EncryptionKeyInput,
  EncryptV2Result,
  EncryptFieldsResult,
  /** @deprecated v1 봉투 형식 */
  EncryptedPayload,
} from './crypto.js';
export { SunsetGatewayError } from './errors.js';
