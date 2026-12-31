import type {
  ChangeTransferData, Part, PartListRequest, PartPage, PartRequest, PartTicket, Transfer,
  TransferCapabilities, TransferListRequest, TransferPage, TransferRequest,
} from './generated/types.gen.js';
import { text, validId, version } from './validate.js';

export type Action = ChangeTransferData['path']['action'];

/** 전송 제어 요청만 제품 API로 보낸다. 본문 요청에 제품 토큰을 사용하지 않는다. */
export interface TransferClient {
  getTransferCapabilities(workspaceId: string, signal?: AbortSignal): Promise<TransferCapabilities>;
  /** 응답 유실 시 같은 requestId와 같은 입력을 사용한다. */
  createTransfer(workspaceId: string, request: TransferRequest, signal?: AbortSignal): Promise<Transfer>;
  listTransfers(workspaceId: string, request?: TransferListRequest, signal?: AbortSignal): Promise<TransferPage>;
  getTransfer(workspaceId: string, id: string, signal?: AbortSignal): Promise<Transfer>;
  /** 서명은 지정한 저장소에만 사용한다. 로그와 영속 저장에서 제외한다. */
  signTransferPart(workspaceId: string, id: string, request: PartRequest, signal?: AbortSignal): Promise<PartTicket>;
  /** 업로드 응답 또는 로컬 저장을 확인한 뒤에만 호출한다. */
  confirmTransferPart(workspaceId: string, id: string, part: Part, signal?: AbortSignal): Promise<Transfer>;
  listTransferParts(workspaceId: string, id: string, request?: PartListRequest, signal?: AbortSignal): Promise<PartPage>;
  /** 변경 번호 충돌과 확인 대기 시 같은 세션을 다시 조회한다. */
  changeTransfer(workspaceId: string, id: string, action: Action, revision: number, signal?: AbortSignal): Promise<Transfer>;
}

export const uuid = (id: string): boolean => text(id) &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
export const positive = (n: number): boolean => Number.isSafeInteger(n) && n > 0;
export const digest = (value?: string): boolean =>
  text(value) && /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(value);
const tag = (value?: string): boolean => text(value) && /^"[!#-~]{1,254}"$/.test(value);
const date = (value: string): boolean => text(value) && Number.isFinite(Date.parse(value));

export function creation(r: TransferRequest): boolean {
  if (!validId(r.requestId) || r.requestId.length > 128 || !text(r.key) || r.key.includes('\0') ||
      new TextEncoder().encode(r.key).length > 1024 || r.key.split('/').some(s => s === '.' || s === '..')) return false;
  if (r.operation === 'download') return r.size === undefined && r.sha256 === undefined &&
    version(r.versionId) && (r.etag === undefined ? r.versionId !== undefined : tag(r.etag));
  return r.size !== undefined && Number.isSafeInteger(r.size) && r.size >= 0 && digest(r.sha256) &&
    r.versionId === undefined && (r.operation === 'create' ? r.etag === undefined : r.operation === 'replace' && tag(r.etag));
}

export function capabilities(c: TransferCapabilities): boolean {
  return c?.checksum === 'SHA256' && positive(c.partSize) && positive(c.maxParts) && c.maxParts <= 10000 &&
    [c.create, c.replace, c.download].every(flag => typeof flag === 'boolean');
}

export function session(s: Transfer): boolean {
  return uuid(s?.id) && text(s.key) && positive(s.partSize) && positive(s.revision) && date(s.expiresAt) &&
    Number.isSafeInteger(s.size) && Number.isSafeInteger(s.confirmedBytes) && s.confirmedBytes >= 0 &&
    s.confirmedBytes <= s.size && version(s.versionId) && (s.etag === undefined || tag(s.etag)) &&
    (s.operation === 'download' ? tag(s.etag) : ['create', 'replace'].includes(s.operation) && digest(s.sha256)) &&
    ['preparing', 'active', 'paused', 'completing', 'verifying', 'completed', 'cleaning', 'cancelled',
      'expired', 'conflict', 'failed'].includes(s.state);
}

export function part(p: Part): boolean {
  return positive(p?.number) && p.number <= 10000 && positive(p.size) && digest(p.checksum) &&
    (p.etag === undefined || tag(p.etag));
}

export function ticket(t: PartTicket, request: PartRequest): boolean {
  if (!date(t?.expiresAt) || !text(t.url) || !t.headers || typeof t.headers !== 'object') return false;
  try {
    const url = new URL(t.url);
    if (url.href !== t.url || url.username || url.password || url.hash ||
        !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))) return false;
    const h = new Headers(t.headers);
    if (request.checksum) return t.method === 'PUT' && [...h].length === 1 &&
      h.get('x-amz-checksum-sha256') === request.checksum && url.searchParams.get('partNumber') === String(request.number);
    return t.method === 'GET' && [...h].length === 2 && tag(h.get('if-match') ?? '') &&
      /^bytes=\d+-\d+$/.test(h.get('range') ?? '');
  } catch {
    return false;
  }
}
