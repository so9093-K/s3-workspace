import { useEffect, useRef, useState, type DragEvent } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, ArrowUpDown, FileUp, FolderOpen, Pause, RefreshCw, Replace } from 'lucide-react';
import { WorkspaceError, type Transfer, type TransferCapabilities, type TransferClient } from '@s3-workspace/sdk';
import { bytes, message, Panel } from './shared';
import { canSave, chooseDestination, download, ReceiptError, TransferError, upload, type Source, type Task, type Upload } from './transfer';
import type { Detail } from './useBrowser';
import './transfers.css';

const states: Record<Transfer['state'], string> = {
  preparing: '준비 중', active: '진행 대기', paused: '일시 정지', completing: '완료 처리 중',
  verifying: '결과 확인 중', completed: '완료', cleaning: '정리 중', cancelled: '취소됨',
  expired: '만료됨', conflict: '대상 충돌', failed: '실패',
};
const kinds = { create: '업로드', replace: '교체', download: '다운로드' };
const parent = (key: string) => key.slice(0, key.lastIndexOf('/') + 1);
const available = (s: Transfer) => s.state === 'active' || s.state === 'paused';
interface Pick { prefix: string; replace?: Source; prior?: Transfer }
interface Draft extends Pick { file: File; name: string }
interface Running { status: string; session?: Transfer; received?: number }
interface Options {
  client: TransferClient; space: string; prefix: string; disconnect: (reason: string) => void;
  refresh: (prefix: string) => void; navigate: (prefix: string) => void;
}

export function useTransfers({ client, space, prefix, disconnect, refresh, navigate }: Options) {
  const [caps, setCaps] = useState<TransferCapabilities>();
  const [items, setItems] = useState<Transfer[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [running, setRunning] = useState<Running>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [drag, setDrag] = useState(false);
  const [notice, setNotice] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const pick = useRef<Pick>({ prefix });
  const operation = useRef<AbortController | null>(null);
  const listing = useRef<AbortController | null>(null);
  const lifetime = useRef(new AbortController());
  const onRefresh = useRef(refresh);
  onRefresh.current = refresh;

  function authFailure(e: unknown) {
    if (e instanceof WorkspaceError && (e.status === 401 || e.kind === 'token')) {
      disconnect(message(e));
      return true;
    }
    return false;
  }

  useEffect(() => {
    const scope = new AbortController();
    lifetime.current = scope;
    client.getTransferCapabilities(space, scope.signal).then(c => {
      if (!scope.signal.aborted && (c.create || c.download || c.replace)) setCaps(c);
    }).catch(e => {
      // 전송 API가 없는 서버에서도 폴더와 객체를 계속 조회한다.
      if (!scope.signal.aborted) authFailure(e);
    });
    return () => {
      scope.abort();
      listing.current?.abort();
      operation.current?.abort();
    };
  }, [client, space]);

  function record(session: Transfer) {
    setItems(old => [session, ...old.filter(item => item.id !== session.id)]);
  }

  async function reload(after?: string) {
    listing.current?.abort();
    const call = new AbortController();
    listing.current = call;
    setLoading(true);
    setError('');
    try {
      const page = await client.listTransfers(space, { cursor: after }, call.signal);
      if (call.signal.aborted) return;
      setCursor(page.nextCursor);
      setItems(old => after ? [...old, ...page.sessions.filter(s => !old.some(o => o.id === s.id))] :
        page.sessions);
    } catch (e) {
      if (call.signal.aborted || authFailure(e)) return;
      setItems([]);
      setCursor(undefined);
      setError(message(e));
    } finally {
      if (!call.signal.aborted) setLoading(false);
    }
  }

  function show() {
    setOpen(true);
    if (!operation.current && !error) void reload();
    setNotice('');
  }

  async function execute(work: (task: Task) => Promise<Transfer>, start: string, prior?: Transfer) {
    if (operation.current) return;
    listing.current?.abort();
    setLoading(false);
    const call = new AbortController();
    operation.current = call;
    const scope = lifetime.current;
    setRunning({ status: start });
    setError('');
    setNotice('');
    let session: Transfer | undefined;
    function report(status: string, current?: Transfer, received?: number) {
      if (call.signal.aborted || scope.signal.aborted) return;
      session = current;
      setRunning({ status, session, received });
      if (current) record(current);
    }
    try {
      const result = await work({ client, space, signal: call.signal, report });
      if (scope.signal.aborted) return;
      record(result);
      setNotice(states[result.state]);
      if (result.state === 'completed' && result.operation !== 'download') onRefresh.current(parent(result.key));
    } catch (e) {
      if (scope.signal.aborted || authFailure(e)) return;
      if (call.signal.aborted && !session) return;
      const reason = e instanceof TransferError ? e.message :
        e instanceof WorkspaceError ? message(e) : '파일 전송이 중단되었습니다. 저장 위치와 저장소 연결을 확인하세요.';
      if (!call.signal.aborted) setError(reason);
      if (e instanceof WorkspaceError && e.status === 403) {
        setItems([]);
        setCursor(undefined);
        return;
      }
      // 재개·취소가 거절된 경우에도 호출자가 본 변경 번호를 다시 사용하지 않는다.
      if (!session && e instanceof WorkspaceError) session = prior;
      if (session) {
        try {
          const current = await client.getTransfer(space, session.id, scope.signal);
          const intent = call.signal.reason;
          const updated = call.signal.aborted && current.revision === session.revision && available(current) &&
            (intent === 'pause' || intent === 'cancel')
            ? await client.changeTransfer(space, current.id, intent, current.revision, scope.signal) : current;
          if (!scope.signal.aborted) {
            record(updated);
            setNotice(states[updated.state]);
            if (updated.state === 'completed' && updated.operation !== 'download') {
              setError('');
              onRefresh.current(parent(updated.key));
            } else if ((updated.state === 'completed' && e instanceof ReceiptError) ||
                       (updated.state === 'cancelled' && e instanceof WorkspaceError)) {
              setError('');
            }
          }
        } catch (issue) {
          if (!scope.signal.aborted && !authFailure(issue)) {
            setError(message(issue));
            setItems(old => old.filter(item => item.id !== session?.id));
          }
        }
      }
    } finally {
      operation.current = null;
      if (!scope.signal.aborted) setRunning(undefined);
    }
  }

  function choose(target: Pick) {
    pick.current = target;
    fileInput.current?.click();
  }

  function stage(file: File, target: Pick) {
    if (!caps || operation.current) return;
    setError('');
    if (file.size > caps.partSize * caps.maxParts) {
      setOpen(true);
      setError('이 연결의 파일 크기 한도는 ' + bytes(caps.partSize * caps.maxParts) + '입니다.');
    } else if (target.prior) {
      startUpload({ file, key: target.prior.key, prior: target.prior });
    } else {
      setDraft({ file, name: file.name, ...target });
    }
  }

  function startUpload(input: Upload) {
    if (!caps) return;
    setDraft(undefined);
    setOpen(true);
    void execute(task => upload(task, input, input.prior?.partSize ?? caps.partSize), '원본 확인 중', input.prior);
  }

  async function save(source: Source, prior?: Transfer) {
    if (operation.current || !canSave()) return;
    const scope = lifetime.current;
    try {
      const destination = await chooseDestination(source.key);
      if (scope.signal.aborted) return;
      setOpen(true);
      void execute(task => download(task, source, destination, prior), '다운로드 준비 중', prior);
    } catch (e) {
      if (!scope.signal.aborted && !(e instanceof DOMException && e.name === 'AbortError')) {
        setError('저장할 위치를 열 수 없습니다.');
        setOpen(true);
      }
    }
  }

  function controls(s: Transfer) {
    if (running?.session?.id === s.id) {
      if (!['업로드 중', '다운로드 중'].includes(running.status)) return null;
      return <>
        <button onClick={() => operation.current?.abort('pause')}><Pause />일시 정지</button>
        <button onClick={() => operation.current?.abort('cancel')}>전송 취소</button>
      </>;
    }
    if (s.state === 'completed' && s.operation !== 'download') return <button onClick={() => {
      setOpen(false); navigate(parent(s.key));
    }}><FolderOpen />위치 열기</button>;
    if (running || (!available(s) && s.state !== 'conflict')) return null;
    return <>
      {available(s) && (s.operation === 'download'
        ? canSave() && s.etag && <button onClick={() => void save({ ...s, etag: s.etag! }, s)}>처음부터 다시 받기</button>
        : <button onClick={() => choose({ prefix: parent(s.key), prior: s })}>원본 선택 후 재개</button>)}
      <button onClick={() => void execute(task => client.changeTransfer(space, s.id, 'cancel', s.revision, task.signal), '취소 중', s)}>
        {s.state === 'conflict' ? '남은 구간 정리' : '전송 취소'}
      </button>
    </>;
  }

  const enabled = !!caps?.create && !running;
  const drop = {
    onDragOver(e: DragEvent) {
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
      setDrag(enabled);
    },
    onDragLeave(e: DragEvent) {
      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDrag(false);
    },
    onDrop(e: DragEvent) {
      e.preventDefault();
      setDrag(false);
      if (!enabled) return;
      const data = e.dataTransfer;
      if (data.files.length !== 1 || data.items[0]?.webkitGetAsEntry?.()?.isDirectory) {
        setOpen(true);
        setError('파일을 한 번에 하나씩 놓아 주세요.');
      } else stage(data.files[0], { prefix });
    },
  };

  function actions(detail: Detail) {
    const data = detail.data;
    if (!caps || !data?.etag) return null;
    const source = { key: data.key, size: data.size, etag: data.etag, versionId: detail.versionId };
    return <div className="object-actions">
      {caps.download && (canSave() ? <button className="outline" disabled={!!running}
        onClick={() => void save(source)}><ArrowDownToLine />다운로드</button> :
        <small>이 브라우저는 저장 위치 선택을 지원하지 않아 다운로드할 수 없습니다.</small>)}
      {caps.replace && !detail.versionId && <button className="outline" disabled={!!running}
        onClick={() => choose({ prefix, replace: source })}><Replace />파일 교체</button>}
    </div>;
  }

  return {
    actions, drop, drag,
    header: caps && <button className="transfer-button" onClick={show} aria-label="전송 목록">
      <ArrowUpDown />{running?.status ?? (error ? '전송 확인' : notice ? '전송 · ' + notice : '전송 목록')}
    </button>,
    upload: caps?.create && <button className="primary upload" aria-label="업로드" disabled={!!running}
      onClick={() => choose({ prefix })}><ArrowUpFromLine /><span>업로드</span></button>,
    dialogs: caps && <>
      <input hidden type="file" ref={fileInput} onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file) stage(file, pick.current);
      }} />
      {draft && <Panel title={draft.replace ? '파일 교체' : '파일 업로드'} modal close={() => setDraft(undefined)}>
        <form className="upload-form" onSubmit={e => {
          e.preventDefault();
          if (!draft.replace && !validName(draft.name)) return;
          startUpload({ file: draft.file, key: draft.replace?.key ?? draft.prefix + draft.name, etag: draft.replace?.etag });
        }}>
          <FileUp size={32} /><strong><bdi>{draft.file.name}</bdi></strong><small>{bytes(draft.file.size)}</small>
          {!draft.replace && <label>저장할 이름<input value={draft.name} required
            onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>}
          <div>저장할 객체 키<code><bdi>{draft.replace?.key ?? draft.prefix + draft.name}</bdi></code></div>
          <p>{draft.replace ? '기존 파일을 교체합니다. 조회 후 대상이 변경되면 교체를 중단합니다.' :
            validName(draft.name) ? '같은 이름의 객체가 있으면 기존 파일을 유지합니다.' : '경로 구분자 없이 파일 이름을 입력하세요.'}</p>
          <button className="primary" disabled={!draft.replace && !validName(draft.name)}>
            {draft.replace ? '교체 확인' : '업로드 시작'}
          </button>
          <button type="button" onClick={() => setDraft(undefined)}>취소</button>
        </form>
      </Panel>}
      {open && <Panel modal title="전송 목록" close={() => setOpen(false)}>
        <div className="queue">
          <div className="queue-top"><span role="status">{running?.status ?? (loading ? '목록 조회 중…' : '내 전송')}</span>
            <button disabled={!!running || loading} onClick={() => void reload()} aria-label="전송 목록 새로고침"><RefreshCw /></button>
          </div>
          {running?.status.startsWith('원본 확인') &&
            <button className="outline" onClick={() => operation.current?.abort('cancel')}>원본 확인 중단</button>}
          {error && <p role="alert">{error}</p>}
          {!error && !loading && !running && !items.length && <p>전송 내역이 없습니다.</p>}
          {items.map(s => {
            const current = running?.session?.id === s.id ? running : undefined;
            const count = current?.received ?? s.confirmedBytes;
            return <article key={s.id}>
              <small>{kinds[s.operation]} · {current?.status ?? states[s.state]}</small>
              <bdi>{s.key}</bdi>
              <progress aria-label={s.key} value={s.size ? count : Number(s.state === 'completed')} max={s.size || 1} />
              <small>{bytes(count)} / {bytes(s.size)}{current?.received !== undefined && ' 수신'}</small>
              {available(s) && <small>만료 {new Date(s.expiresAt).toLocaleString('ko')}</small>}
              {s.state === 'conflict' && <p>기존 객체를 유지했습니다. 다른 이름으로 다시 업로드할 수 있습니다.</p>}
              <div>{controls(s)}</div>
            </article>;
          })}
          {cursor && <button className="outline" disabled={loading || !!running} onClick={() => void reload(cursor)}>더 불러오기</button>}
        </div>
      </Panel>}
    </>,
  };
}

function validName(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && !/[\/\\\x00-\x1f]/.test(name);
}
