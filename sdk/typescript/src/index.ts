import { createClient } from './generated/client/index.js';
import * as api from './generated/sdk.gen.js';
import type {
  Error as ApiError, ListRequest, ListWorkspacesResponse, ObjectMetadata, Page, StatRequest,
} from './generated/types.gen.js';
import * as valid from './validate.js';

export type {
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
export function createWorkspaceClient({ baseUrl, getToken, fetch = globalThis.fetch }: ClientOptions): WorkspaceClient {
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

  function read<T>(result: Result<T>, signal: AbortSignal | undefined, validate: (data: T) => boolean): T {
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
    if (status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('Content-Type') ?? '') ||
        data === undefined || !validate(data)) {
      throw new WorkspaceError('contract', status);
    }
    return data;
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
  };
}
