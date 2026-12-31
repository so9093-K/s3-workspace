import type {
  Error as ApiError, ListRequest, ListWorkspacesResponse, ObjectMetadata, Page, StatRequest,
} from './generated/types.gen.js';

export const validId = (value: string): boolean =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value);

export const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.isWellFormed();

export const prefix = (value: unknown): value is string =>
  value === '' || (text(value) && value.endsWith('/'));

export const version = (value: unknown): boolean =>
  value === undefined || (text(value) && value !== 'null');

export function workspaces(data: ListWorkspacesResponse): boolean {
  return Array.isArray(data?.workspaces) && data.workspaces.every(w =>
    w && validId(w.id) && text(w.name) && text(w.bucket) && prefix(w.rootPrefix)
  ) && new Set(data.workspaces.map(w => w.id)).size === data.workspaces.length;
}

function objectInfo(item: ObjectMetadata): boolean {
  return text(item.key) && Number.isSafeInteger(item.size) && item.size >= 0 &&
    (item.etag === undefined || typeof item.etag === 'string') &&
    (item.lastModified === undefined || (text(item.lastModified) &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i.test(item.lastModified) &&
      Number.isFinite(Date.parse(item.lastModified))));
}

export function metadata(item: ObjectMetadata, request: StatRequest): boolean {
  return item?.key === request.key && objectInfo(item) &&
    (item.contentType === undefined || typeof item.contentType === 'string') &&
    version(item.versionId) && (request.versionId === undefined || item.versionId === request.versionId);
}

export function page(data: Page, request: ListRequest): boolean {
  if (!prefix(data?.prefix) || (request.prefix !== undefined && request.prefix !== data.prefix) ||
      !Array.isArray(data.entries) || data.entries.length > (request.limit ?? 100) ||
      (data.nextCursor !== undefined && (!text(data.nextCursor) || data.nextCursor === request.cursor))) {
    return false;
  }
  const base = data.prefix;
  return data.entries.every(item => {
    if (item?.kind === 'folder') {
      return prefix(item.prefix) && item.prefix.startsWith(base) && item.prefix !== base &&
        !item.prefix.slice(base.length, -1).includes('/');
    }
    // 현재 접두사와 같은 키의 객체도 목록에 포함된다.
    return item?.kind === 'object' && objectInfo(item) &&
      item.key.startsWith(base) && !item.key.slice(base.length).includes('/');
  });
}

const statuses: Record<ApiError['code'], number> = {
  INVALID_REQUEST: 400, UNAUTHENTICATED: 401, ACCESS_DENIED: 403, NOT_FOUND: 404,
  CURSOR_INVALID: 409, VERSION_UNSUPPORTED: 409, STORAGE_PROTOCOL_ERROR: 502,
  IDEMPOTENCY_CONFLICT: 409, REVISION_CONFLICT: 409, TRANSFER_STATE_CONFLICT: 409,
  PART_CONFLICT: 409, OBJECT_CHANGED: 412,
  STORAGE_UNAVAILABLE: 503, INTERNAL_ERROR: 500,
};

export function apiError(value: unknown, status: number): value is ApiError {
  const error = value as Partial<ApiError> | null;
  return !!error && text(error.code) && Object.hasOwn(statuses, error.code) &&
    statuses[error.code] === status && text(error.requestId) && /^[\w.-]{1,128}$/.test(error.requestId);
}
