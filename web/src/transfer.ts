import { sha256 } from '@noble/hashes/sha2.js';
import { WorkspaceError, type Part, type PartTicket, type Transfer, type TransferClient, type TransferRequest } from '@s3-workspace/sdk';

export class TransferError extends Error {}
// 로컬 저장이 끝난 뒤 서버의 완료 여부만 불명확한 경우를 구별한다.
export class ReceiptError extends TransferError {}

export interface Task {
  client: TransferClient;
  space: string;
  signal: AbortSignal;
  report: (status: string, session?: Transfer, received?: number) => void;
}

const origins = new Set((import.meta.env.VITE_STORAGE_ORIGINS ?? 'http://127.0.0.1:9000')
  .split(',').map((o: string) => o.trim()));
const base64 = (value: Uint8Array) => btoa(String.fromCharCode(...value));
const digest = (data: Uint8Array) => base64(sha256(data));

// 본문은 제품 API 클라이언트를 거치지 않는다. 저장소 응답과 URL은 오류 메시지에 포함하지 않는다.
async function direct(ticket: PartTicket, signal: AbortSignal, body?: Uint8Array<ArrayBuffer>): Promise<Response> {
  const url = new URL(ticket.url);
  if (!origins.has(url.origin) || !url.searchParams.has('X-Amz-Signature') ||
      ticket.method !== (body ? 'PUT' : 'GET')) {
    throw new TransferError('저장소 주소와 서명 설정을 확인하세요.');
  }
  const response = await fetch(url, {
    method: ticket.method, headers: ticket.headers, signal, body, redirect: 'error',
    cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
  });
  if (response.status === 412 || response.status === 404) throw new TransferError('원본이 변경되었거나 사라졌습니다. 상세를 다시 조회하세요.');
  if (response.status === 403) throw new TransferError('저장소가 요청을 거부했습니다. 권한과 서명 만료 여부를 확인하세요.');
  if (response.status !== (body ? 200 : 206)) {
    await response.body?.cancel();
    throw new TransferError('저장소가 전송 구간을 처리하지 못했습니다.');
  }
  return response;
}

async function fingerprints(file: File, partSize: number, task: Task) {
  const full = sha256.create();
  const checksums: string[] = [];
  for (let pos = 0; pos < file.size; pos += partSize) {
    const part = sha256.create();
    const end = Math.min(pos + partSize, file.size);
    for (let start = pos; start < end; start += 1024 * 1024) {
      task.signal.throwIfAborted();
      const bytes = new Uint8Array(await file.slice(start, Math.min(start + 1024 * 1024, end)).arrayBuffer());
      full.update(bytes);
      part.update(bytes);
    }
    checksums.push(base64(part.digest()));
    task.report('원본 확인 중 · ' + Math.floor(100 * end / file.size) + '%');
  }
  return { checksums, sha256: base64(full.digest()) };
}

async function confirmed(task: Task, session: Transfer, checksums: string[]): Promise<Set<number>> {
  const numbers = new Set<number>();
  let after = 0;
  for (;;) {
    const page = await task.client.listTransferParts(task.space, session.id, { after }, task.signal);
    for (const p of page.parts) {
      if (p.checksum !== checksums[p.number - 1] || p.size !== Math.min(session.partSize,
        session.size - (p.number - 1) * session.partSize)) {
        throw new TransferError('이미 저장된 구간과 원본이 다릅니다.');
      }
      numbers.add(p.number);
      after = p.number;
    }
    if (!page.more) return numbers;
  }
}

export type Upload = { file: File; key: string; etag?: string; prior?: Transfer };

async function begin(task: Task, input: TransferRequest, prior?: Transfer): Promise<Transfer> {
  const { client, space, signal } = task;
  const session = prior
    ? await client.changeTransfer(space, prior.id, 'resume', prior.revision, signal)
    : await client.createTransfer(space, input, signal).catch(e => {
      // 생성 응답만 유실되면 동일한 중복 방지 키로 한 번만 다시 조회한다.
      if (!(e instanceof WorkspaceError) || e.kind !== 'network' || signal.aborted) throw e;
      return client.createTransfer(space, input, signal);
    });
  if (session.state !== 'active' || session.key !== input.key || session.operation !== input.operation ||
      session.size !== (prior?.size ?? input.size ?? session.size) ||
      (prior && (session.etag !== prior.etag || session.versionId !== prior.versionId ||
        session.sha256 !== prior.sha256 || session.partSize !== prior.partSize))) {
    throw new TransferError('전송 조건이 달라졌습니다. 목록에서 상태를 다시 확인하세요.');
  }
  return session;
}

/** 재개 시 최초 파일 지문과 이미 등록한 구간을 모두 대조한다. */
export async function upload(task: Task, input: Upload, partSize: number): Promise<Transfer> {
  const { client, space, signal, report } = task;
  const { file, key, etag, prior } = input;
  const plan = await fingerprints(file, partSize, task);
  if (prior && (file.size !== prior.size || plan.sha256 !== prior.sha256)) {
    throw new TransferError('선택한 파일이 최초 원본과 다릅니다. 같은 파일을 다시 선택하세요.');
  }
  report('업로드 준비 중');
  let session = await begin(task, {
    key, etag, size: file.size, requestId: crypto.randomUUID(), sha256: plan.sha256,
    operation: prior?.operation ?? (etag ? 'replace' : 'create'),
  }, prior);
  if (session.partSize !== partSize) throw new TransferError('구간 크기가 변경되었습니다. 전송 목록에서 다시 시작하세요.');
  report('업로드 중', session);
  const skip = prior ? await confirmed(task, session, plan.checksums) : new Set<number>();
  for (const [i, checksum] of plan.checksums.entries()) {
    const number = i + 1;
    if (skip.has(number)) continue;
    signal.throwIfAborted();
    const data = new Uint8Array(await file.slice(i * partSize, (i + 1) * partSize).arrayBuffer());
    if (digest(data) !== checksum) throw new TransferError('전송 도중 원본 파일이 변경되었습니다.');
    const ticket = await client.signTransferPart(space, session.id, { number, checksum }, signal);
    const response = await direct(ticket, signal, data);
    const tag = response.headers.get('ETag');
    const returned = response.headers.get('x-amz-checksum-sha256');
    if (!tag || (returned && returned !== checksum)) throw new TransferError('저장소의 구간 검증 결과를 확인할 수 없습니다.');
    session = await client.confirmTransferPart(space, session.id, { number, size: data.length, checksum, etag: tag }, signal);
    report('업로드 중', session);
  }
  report('완료 확인 중', session);
  return client.changeTransfer(space, session.id, 'complete', session.revision, signal);
}

type Picker = (options: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
export const canSave = () => typeof (window as Window & { showSaveFilePicker?: Picker }).showSaveFilePicker === 'function';

export function chooseDestination(key: string): Promise<FileSystemFileHandle> {
  const name = key.split('/').at(-1) ?? '';
  const invalid = /[<>:"/\\|?*\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);
  return (window as Window & { showSaveFilePicker?: Picker }).showSaveFilePicker!({
    suggestedName: name && !invalid && new TextEncoder().encode(name).length <= 240 ? name : undefined,
  });
}

async function receive(task: Task, session: Transfer, number: number, sink: FileSystemWritableFileStream): Promise<Part> {
  const { client, space, signal } = task;
  const start = (number - 1) * session.partSize;
  const end = Math.min(start + session.partSize, session.size) - 1;
  const ticket = await client.signTransferPart(space, session.id, { number }, signal);
  const headers = new Headers(ticket.headers);
  if (headers.get('Range') !== `bytes=${start}-${end}` || headers.get('If-Match') !== session.etag ||
      new URL(ticket.url).searchParams.get('versionId') !== (session.versionId ?? null)) {
    throw new TransferError('요청한 버전 또는 범위가 일치하지 않습니다.');
  }
  const response = await direct(ticket, signal);
  const range = response.headers.get('Content-Range');
  if (!response.body || range !== `bytes ${start}-${end}/${session.size}` || response.headers.get('ETag') !== session.etag) {
    await response.body?.cancel();
    throw new TransferError('원본 또는 응답 범위가 달라 저장을 중단했습니다.');
  }
  const reader = response.body.getReader();
  const hash = sha256.create();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      signal.throwIfAborted();
      size += value.length;
      if (size > end - start + 1) throw new TransferError('요청한 범위를 초과한 응답입니다.');
      hash.update(value);
      await sink.write(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (size !== end - start + 1) throw new TransferError('일부 데이터가 누락되어 저장을 중단했습니다.');
  return { number, size, checksum: base64(hash.digest()) };
}

export interface Source { key: string; etag: string; size: number; versionId?: string }

/** 로컬 임시 파일을 재사용하지 않는다. 새로 저장할 때 첫 구간부터 다시 검증한다. */
export async function download(task: Task, source: Source, destination: FileSystemFileHandle, prior?: Transfer): Promise<Transfer> {
  const { client, space, signal, report } = task;
  const { key, etag, versionId } = source;
  const session = await begin(task, { requestId: crypto.randomUUID(), operation: 'download', key, etag, versionId }, prior);
  if (session.size !== source.size) throw new TransferError('원본 크기가 변경되었습니다.');
  report('다운로드 중', session, 0);
  const parts: Part[] = [];
  signal.throwIfAborted();
  const sink = await destination.createWritable();
  try {
    for (let n = 1; n <= Math.ceil(session.size / session.partSize); n++) {
      parts.push(await receive(task, session, n, sink));
      report('다운로드 중', session, Math.min(session.size, n * session.partSize));
    }
    signal.throwIfAborted();
    report('저장 확인 중', session, session.size);
    await sink.close();
  } catch (error) {
    await sink.abort().catch(() => {});
    throw error;
  }
  try {
    for (const p of parts) await client.confirmTransferPart(space, session.id, p, signal);
    return await client.changeTransfer(space, session.id, 'complete', session.revision, signal);
  } catch (error) {
    if (error instanceof WorkspaceError && (error.status === 401 || error.kind === 'token')) throw error;
    throw new ReceiptError('파일을 저장했습니다. 서버의 완료 상태를 다시 확인하세요.');
  }
}
