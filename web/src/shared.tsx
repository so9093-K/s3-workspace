import { useEffect, useRef, useState, type ReactNode } from 'react';
import { File, FileImage, FileJson, FileSpreadsheet, FileText, Folder, Layers, X } from 'lucide-react';
import { WorkspaceError, type Page } from '@s3-workspace/sdk';

export type Entry = Page['entries'][number];
export const raw = (entry: Entry): string => entry.kind === 'folder' ? entry.prefix : entry.key;
export const id = (entry: Entry): string => entry.kind + ':' + raw(entry);
export const label = (entry: Entry, prefix: string): string =>
  entry.kind === 'folder' ? entry.prefix.slice(prefix.length, -1) || '빈 경로 조각'
    : entry.key.slice(prefix.length) || '접두사와 같은 키';
export function bytes(size: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const index = size ? Math.min(5, Math.floor(Math.log2(size) / 10)) : 0;
  return (size / 1024 ** index).toLocaleString('ko', { maximumFractionDigits: 1 }) + ' ' + units[index];
}

export function message(error: unknown): string {
  if (!(error instanceof WorkspaceError)) return '요청을 처리할 수 없습니다.';
  const reasons = {
    UNAUTHENTICATED: '제품 토큰을 확인하고 다시 연결하세요.',
    ACCESS_DENIED: '이 작업에 대한 접근 권한이 없습니다.',
    NOT_FOUND: '워크스페이스, 객체 또는 버전을 찾을 수 없습니다.',
    INVALID_REQUEST: '입력한 요청을 확인하세요.',
    VERSION_UNSUPPORTED: '이 연결은 고정 버전 조회를 지원하지 않습니다.',
    STORAGE_PROTOCOL_ERROR: '저장소 응답을 확인할 수 없습니다.',
    STORAGE_UNAVAILABLE: '저장소에 연결할 수 없습니다.',
    CURSOR_INVALID: '페이지가 만료되었습니다.',
    IDEMPOTENCY_CONFLICT: '이미 다른 전송에 사용된 요청 ID입니다.',
    REVISION_CONFLICT: '전송 상태가 변경되었습니다. 다시 조회하세요.',
    TRANSFER_STATE_CONFLICT: '현재 전송 상태에서는 수행할 수 없습니다.',
    PART_CONFLICT: '전송 구간의 기록을 다시 확인하세요.',
    OBJECT_CHANGED: '저장소의 객체가 변경되었습니다.',
    INTERNAL_ERROR: '서버에서 요청을 처리할 수 없습니다.',
  };
  const generic = {
    token: '제품 토큰을 확인하세요.', input: '입력값을 확인하세요.', cancelled: '',
    http: '요청이 거부되었습니다.', contract: 'API 응답 형식이 올바르지 않습니다.',
    network: '조회 서버에 연결할 수 없습니다.',
  };
  return (error.code ? reasons[error.code] : generic[error.kind]) +
    (error.requestId ? ' · 요청 ID ' + error.requestId : '');
}

export function Brand() {
  return <div className="brand"><Layers size={33} /> S3 Workspace</div>;
}

export function Picture({ entry, size = 24 }: { entry: Entry; size?: number }) {
  const ext = raw(entry).split('.').pop()?.toLowerCase();
  const [Icon, color] = entry.kind === 'folder' ? [Folder, '#6385ed'] :
    ext === 'pdf' ? [FileText, '#dc5454'] :
    ['xlsx', 'csv', 'parquet'].includes(ext ?? '') ? [FileSpreadsheet, '#118767'] :
    ['jpg', 'png', 'webp'].includes(ext ?? '') ? [FileImage, '#9755ce'] :
    ext === 'json' ? [FileJson, '#bc7326'] : [File, '#6a7fa8'];
  return <Icon size={size} color={color} strokeWidth={1.6} fill={entry.kind === 'folder' ? '#92adff' : 'none'} />;
}

export function useNarrow(query: string): boolean {
  const [matches, set] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const change = () => set(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, [query]);
  return matches;
}

export function Panel({ title, close, modal, children, side = 'right' }: {
  title: string; close: () => void; modal: boolean; children: ReactNode; side?: 'left' | 'right';
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (modal) dialog?.showModal();
    return () => dialog?.close();
  }, [modal]);
  function dismiss() {
    ref.current?.close();
    close();
  }
  const content = <>
    <div className="panel-title"><h2>{title}</h2><button aria-label={title + ' 닫기'} onClick={dismiss}><X /></button></div>
    {children}
  </>;
  return modal ? <dialog aria-label={title} className={side} ref={ref} onCancel={dismiss}>{content}</dialog> :
    <aside aria-label={title} className="details">{content}</aside>;
}
