import { useState, type ReactNode } from 'react';
import { Copy, Search } from 'lucide-react';
import { bytes, Picture } from './shared';
import type { Detail } from './useBrowser';

export function Lookup({ open, invalidate }: {
  open: (key: string, version?: string) => void;
  invalidate: () => void;
}) {
  const [key, setKey] = useState('');
  const [version, setVersion] = useState('');
  return <form className="lookup" onChange={invalidate} onSubmit={e => { e.preventDefault(); open(key, version || undefined); }}>
    <h2>원본 키로 상세 조회</h2>
    <label>원본 객체 키<textarea required value={key} onChange={e => setKey(e.target.value)} /></label>
    <label>버전 ID<input value={version} placeholder="생략하면 최신본" onChange={e => setVersion(e.target.value)} /></label>
    <button className="primary"><Search /> 조회</button>
  </form>;
}

export function CopyButton({ value, title }: { value: string; title: string }) {
  const [state, setState] = useState<'done' | 'manual'>();
  return <div className="copy">
    <button onClick={async () => {
      try {
        await navigator.clipboard.writeText(value);
        setState('done');
      } catch {
        setState('manual');
      }
    }}><Copy />{title}</button>
    <span role="status">{state === 'done' && '복사 완료'}</span>
    {state === 'manual' && <label>직접 복사<textarea autoFocus readOnly value={value}
      onFocus={e => e.currentTarget.select()} /></label>}
  </div>;
}

export function ObjectPanel({ detail, open, refresh, actions }: {
  actions: ReactNode;
  detail: Detail; open: (version?: string) => void; refresh: () => void;
}) {
  const { data, key, versionId, entry, error } = detail;
  const [version, setVersion] = useState(versionId ?? '');
  return <>
    {error ? <div role="alert">{error}<button onClick={() => open(versionId)}>다시 시도</button></div> :
      !data ? <p role="status">상세 조회 중…</p> : <>
        <div className="art"><Picture entry={{ kind: 'object', ...data }} size={64} /></div>
        <h2>{key.split('/').at(-1) || key}</h2>
        <p>{data.contentType}</p>
        {!versionId && data.etag && entry?.etag && entry.etag !== data.etag &&
          <p role="alert">목록 조회 후 변경된 객체입니다. <button onClick={refresh}>목록 새로고침</button></p>}
        {actions}
        <dl>
          <dt>크기</dt><dd title={data.size + ' B'}>{bytes(data.size)}</dd>
          {data.lastModified && <><dt>수정일</dt><dd>{new Date(data.lastModified).toLocaleString('ko')}</dd></>}
          <dt>조회 기준</dt><dd>{versionId ? '고정 버전' : '최신본'}</dd>
          {data.versionId && <><dt>버전 ID</dt><dd>{data.versionId}</dd></>}
          {data.etag && <><dt>ETag</dt><dd>{data.etag}</dd></>}
        </dl>
        <h3>원본 객체 키</h3><code>{key}</code>
        <CopyButton title="원본 키 복사" value={key} />
      </>}
    <form className="version" onSubmit={e => { e.preventDefault(); open(version || undefined); }}>
      <label>버전 ID<input placeholder="생략하면 최신본" value={version} onChange={e => setVersion(e.target.value)} /></label>
      <button className="outline">버전 조회</button>
    </form>
  </>;
}
