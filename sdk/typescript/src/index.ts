import { createClient } from './generated/client/index.js';
import * as api from './generated/sdk.gen.js';
import type {
  Error as ApiError, ListRequest, ListWorkspacesResponse, ObjectMetadata, Page, StatRequest,
} from './generated/types.gen.js';
import * as transfer from './transfer.js';
export type { TransferClient, Action } from './transfer.js';
import * as valid from './validate.js';

export type {
  Transfer, TransferCapabilities, TransferRequest, TransferPage, Part, PartTicket, PartPage,
  FolderEntry, ListRequest, ListWorkspacesResponse, ObjectEntry, ObjectMetadata,
  Page, StatRequest, Workspace,
} from './generated/types.gen.js';

export interface ClientOptions {
  /** 경로가 없는 API 출처. 로컬 개발 외에는 HTTPS를 사용한다. */
  baseUrl: string;
  /** 매 요청마다 현재 제품 토큰을 반환한다. */
  getToken: () => string;
  fetch?: (request: Request) => Promise<Response>;
}

export interface WorkspaceClient {
  /** 허용된 워크스페이스를 반환한다. 저장소 연결은 검사하지 않는다. */
  listWorkspaces(signal?: AbortSignal): Promise<ListWorkspacesResponse>;
  /** 한 페이지만 읽는다. 다음 호출은 같은 접두사와 크기에 응답 커서를 전달한다. */
  listEntries(workspaceId: string, request?: ListRequest, signal?: AbortSignal): Promise<Page>;
  /** 버전 생략 시 최신 메타데이터를 읽는다. 고정 버전의 실패를 최신본으로 대체하지 않는다. */
  statObject(workspaceId: string, request: StatRequest, signal?: AbortSignal): Promise<ObjectMetadata>;
}

export type Failure = 'input' | 'token' | 'cancelled' | 'network' | 'http' | 'contract';

/** 서버 원문과 인증 헤더는 노출하지 않는다. HTTP 오류의 상세는 code와 requestId로 확인한다. */
export class WorkspaceError extends Error {
  readonly name = 'WorkspaceError';
  constructor(
    readonly kind: Failure,
    readonly status?: number,
    readonly code?: ApiError['code'],
    readonly requestId?: string,
  ) {
    super(code ?? kind);
  }
}

function originOf(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WorkspaceError('input');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.href !== url.origin + '/' || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new WorkspaceError('input');
  }
  return url.origin;
}

// 잘못된 필드를 버리면 루트 조회나 최신본 조회로 요청 의미가 바뀔 수 있다.
function checkBody(value: unknown, fields: readonly string[]): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !fields.includes(key))) {
    throw new WorkspaceError('input');
  }
}

interface Result<T> {
  response?: Response;
  data?: T;
  error?: unknown;
}

/** 모든 작업은 실패 시 WorkspaceError로 거절된다. 재시도와 페이지 순회는 호출자가 결정한다. */
export function createWorkspaceClient({ baseUrl, getToken, fetch = globalThis.fetch }: ClientOptions): WorkspaceClient & transfer.TransferClient {
  const origin = originOf(baseUrl);
  const client = createClient({
    baseUrl: origin,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    parseAs: 'json',
    fetch: async request => {
      if (!(request instanceof Request) || new URL(request.url).origin !== origin) throw new WorkspaceError('input');
      request.signal.throwIfAborted();
      try {
        const token = getToken();
        if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new Error();
        request.headers.set('Authorization', 'Bearer ' + token);
      } catch {
        throw new WorkspaceError('token');
      }
      return fetch(request);
    },
  });

  function read<T>(result: Result<T>, signal: AbortSignal | undefined, validate: (data: T) => boolean, accepted = false): T {
    if (signal?.aborted) throw new WorkspaceError('cancelled');
    const { response, data, error } = result;
    if (!response) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError('network');
    }
    const { status } = response;
    if (!response.ok) {
      if (valid.apiError(error, status)) throw new WorkspaceError('http', status, error.code, error.requestId);
      throw new WorkspaceError('http', status);
    }
    if ((status !== 200 && !(accepted && status === 202)) || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('Content-Type') ?? '') ||
        data === undefined || !validate(data)) {
      throw new WorkspaceError('contract', status);
    }
    return data;
  }

  function sessionPath(workspaceId: string, id: string) {
    if (!valid.validId(workspaceId) || !transfer.uuid(id)) throw new WorkspaceError('input');
    return { workspaceId, id };
  }

  return {
    async listWorkspaces(signal) {
      return read(await api.listWorkspaces({ client, signal }), signal, valid.workspaces);
    },
    async listEntries(workspaceId, request = {}, signal) {
      checkBody(request, ['prefix', 'limit', 'cursor']);
      const { prefix, limit, cursor } = request;
      if (!valid.validId(workspaceId) || (prefix !== undefined && !valid.prefix(prefix)) ||
          (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000)) ||
          (cursor !== undefined && !valid.text(cursor))) throw new WorkspaceError('input');
      const body = { prefix, limit, cursor };
      const result = await api.listEntries({ client, path: { workspaceId }, body, signal });
      return read(result, signal, page => valid.page(page, body));
    },
    async statObject(workspaceId, request, signal) {
      checkBody(request, ['key', 'versionId']);
      const { key, versionId } = request;
      if (!valid.validId(workspaceId) || !valid.text(key) || !valid.version(versionId)) throw new WorkspaceError('input');
      const body = { key, versionId };
      const result = await api.statObject({ client, path: { workspaceId }, body, signal });
      return read(result, signal, item => valid.metadata(item, body));
    },
    async getTransferCapabilities(workspaceId, signal) {
      if (!valid.validId(workspaceId)) throw new WorkspaceError('input');
      return read(await api.getTransferCapabilities({ client, path: { workspaceId }, signal }), signal, transfer.capabilities);
    },
    async createTransfer(workspaceId, body, signal) {
      checkBody(body, ['requestId', 'operation', 'key', 'size', 'sha256', 'etag', 'versionId']);
      if (!valid.validId(workspaceId) || !transfer.creation(body)) throw new WorkspaceError('input');
      const result = await api.createTransfer({ client, path: { workspaceId }, body, signal });
      return read(result, signal, s => transfer.session(s) && s.key === body.key && s.operation === body.operation &&
        (body.operation === 'download'
          ? (!body.versionId || s.versionId === body.versionId) && (!body.etag || s.etag === body.etag)
          : s.size === body.size && s.sha256 === body.sha256), true);
    },
    async listTransfers(workspaceId, body = {}, signal) {
      checkBody(body, ['cursor']);
      if (!valid.validId(workspaceId) || (body.cursor !== undefined && !transfer.uuid(body.cursor))) throw new WorkspaceError('input');
      const result = await api.listTransfers({ client, path: { workspaceId }, body, signal });
      return read(result, signal, p => Array.isArray(p?.sessions) && p.sessions.length <= 50 &&
        p.sessions.every(transfer.session) && (p.nextCursor === undefined ||
          (transfer.uuid(p.nextCursor) && p.nextCursor !== body.cursor)));
    },
    async getTransfer(workspaceId, id, signal) {
      const result = await api.getTransfer({ client, path: sessionPath(workspaceId, id), signal });
      return read(result, signal, s => transfer.session(s) && s.id === id, true);
    },
    async signTransferPart(workspaceId, id, body, signal) {
      checkBody(body, ['number', 'checksum']);
      if (!transfer.positive(body.number) || body.number > 10000 ||
          (body.checksum !== undefined && !transfer.digest(body.checksum))) throw new WorkspaceError('input');
      const result = await api.signTransferPart({ client, path: sessionPath(workspaceId, id), body, signal });
      return read(result, signal, t => transfer.ticket(t, body));
    },
    async confirmTransferPart(workspaceId, id, body, signal) {
      checkBody(body, ['number', 'size', 'etag', 'checksum']);
      if (!transfer.part(body)) throw new WorkspaceError('input');
      const result = await api.confirmTransferPart({ client, path: sessionPath(workspaceId, id), body, signal });
      return read(result, signal, s => transfer.session(s) && s.id === id);
    },
    async listTransferParts(workspaceId, id, body = {}, signal) {
      checkBody(body, ['after']);
      const after = body.after ?? 0;
      if (!Number.isInteger(after) || after < 0 || after > 10000 || body.after === null) throw new WorkspaceError('input');
      const result = await api.listTransferParts({ client, path: sessionPath(workspaceId, id), body, signal });
      return read(result, signal, p => Array.isArray(p?.parts) && p.parts.length <= 50 &&
        typeof p.more === 'boolean' && (!p.more || p.parts.length > 0) && p.parts.every((part, i) =>
          transfer.part(part) && part.number > (i ? p.parts[i - 1].number : after)));
    },
    async changeTransfer(workspaceId, id, action, revision, signal) {
      if (!['pause', 'resume', 'cancel', 'complete'].includes(action) || !transfer.positive(revision)) throw new WorkspaceError('input');
      const path = { ...sessionPath(workspaceId, id), action };
      const result = await api.changeTransfer({ client, path, body: { revision }, signal });
      return read(result, signal, s => transfer.session(s) && s.id === id, true);
    },
  };
}
