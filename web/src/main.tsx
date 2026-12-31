import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import { ArrowRight, KeyRound, LockKeyhole, LogOut } from 'lucide-react';
import { createWorkspaceClient, type Workspace, type WorkspaceClient, type TransferClient } from '@s3-workspace/sdk';
import { Brand, message } from './shared';
import { Explorer } from './Explorer';
import './style.css';

type Session = { client: WorkspaceClient & TransferClient; spaces: Workspace[] };

function App() {
  const [session, setSession] = useState<Session>();
  const [space, select] = useState<Workspace>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const token = useRef('');
  const request = useRef<AbortController | null>(null);

  function disconnect(reason = '') {
    request.current?.abort();
    token.current = '';
    setSession(undefined);
    select(undefined);
    setPending(false);
    setError(reason);
  }

  useEffect(() => {
    const reset = () => disconnect();
    window.addEventListener('pagehide', reset);
    return () => window.removeEventListener('pagehide', reset);
  }, []);

  async function connect(value: string) {
    disconnect();
    token.current = value;
    setPending(true);
    const controller = new AbortController();
    request.current = controller;
    try {
      const client = createWorkspaceClient({ baseUrl: location.origin, getToken: () => token.current });
      const { workspaces } = await client.listWorkspaces(controller.signal);
      if (controller.signal.aborted) return;
      setSession({ client, spaces: workspaces });
      if (workspaces.length === 1) select(workspaces[0]);
      setPending(false);
    } catch (e) {
      if (!controller.signal.aborted) disconnect(message(e));
    }
  }

  if (session && space) return <Explorer key={space.id} client={session.client} workspace={space}
    spaces={session.spaces} select={select} disconnect={disconnect} />;

  return <main className="welcome"><section className="card">
    <Brand />
    {session ? <>
      <h1>{session.spaces.length ? '워크스페이스 선택' : '할당된 워크스페이스가 없습니다'}</h1>
      {session.spaces.map(item => <button className="choose" key={item.id} onClick={() => select(item)}>
        <span>{item.name}<small>{item.bucket} / {item.rootPrefix}</small></span><ArrowRight />
      </button>)}
      <button onClick={() => disconnect()}><LogOut /> 연결 해제</button>
    </> : <>
      <h1>워크스페이스 연결</h1>
      <p>연결된 저장소에서 폴더를 탐색하고 객체 정보를 확인하세요.</p>
      <form autoComplete="off" onSubmit={event => {
        event.preventDefault();
        const field = event.currentTarget.querySelector('input')!;
        const value = field.value;
        field.value = '';
        void connect(value);
      }}>
        <label htmlFor="token">제품 토큰</label>
        <div className="field"><KeyRound /><input id="token" type="password" required autoComplete="off"
          placeholder="제품 토큰 입력" disabled={pending} /></div>
        {error && <p role="alert">{error}</p>}
        <button className="primary" disabled={pending}>{pending ? '연결 중…' : '연결하기'} <ArrowRight /></button>
        {pending && <button type="button" onClick={() => disconnect()}>취소</button>}
      </form>
      <small><LockKeyhole size={14} /> 토큰은 이 탭의 메모리에만 보관됩니다.</small>
    </>}
  </section></main>;
}

createRoot(document.getElementById('root')!).render(<App />);
