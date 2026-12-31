import { useEffect, useRef, useState } from 'react';
import { WorkspaceError, type ObjectMetadata, type ObjectEntry, type Workspace, type WorkspaceClient } from '@s3-workspace/sdk';
import { id, message, type Entry } from './shared';

interface Listing {
  prefix: string;
  rows: Entry[];
  cursor?: string;
  error?: string;
  denied?: boolean;
  loading: boolean;
  notice?: string;
}

export interface Detail {
  key: string;
  versionId?: string;
  entry?: ObjectEntry;
  data?: ObjectMetadata;
  error?: string;
}

function empty(prefix: string): Listing {
  return { prefix, rows: [], loading: true };
}

export function useBrowser(client: WorkspaceClient, workspace: Workspace, disconnect: (reason: string) => void) {
  const { id: workspaceId, rootPrefix } = workspace;
  const [list, setList] = useState<Listing>(() => empty(rootPrefix));
  const [detail, setDetail] = useState<Detail>();
  const [selected, setSelected] = useState<Map<string, Entry>>(new Map());
  const [folders, setFolders] = useState(new Map<string, string[]>());
  const listCall = useRef<AbortController | null>(null);
  const statCall = useRef<AbortController | null>(null);

  function close() {
    statCall.current?.abort();
    setDetail(undefined);
  }

  function clear() {
    close();
    setSelected(new Map());
    setFolders(new Map());
  }

  function expired(e: unknown): boolean {
    if (!(e instanceof WorkspaceError) || (e.status !== 401 && e.kind !== 'token')) return false;
    listCall.current?.abort();
    statCall.current?.abort();
    disconnect(message(e));
    return true;
  }

  async function load(prefix: string, prior?: Listing, notice?: string) {
    if (prior && (prior.loading || !prior.cursor)) return;
    listCall.current?.abort();
    const call = new AbortController();
    listCall.current = call;
    if (!prior) {
      close();
      setSelected(new Map());
    }
    setList({ ...(prior ?? empty(prefix)), loading: true, error: undefined, notice });
    try {
      const result = await client.listEntries(workspaceId, { prefix, cursor: prior?.cursor }, call.signal);
      if (call.signal.aborted) return;
      const byId = new Map(prior?.rows.map(item => [id(item), item]));
      for (const item of result.entries) byId.set(id(item), item);
      const rows = [...byId.values()];
      setList({ prefix, rows, loading: false, cursor: result.nextCursor, notice });
      setFolders(old => {
        const next = new Map([...old].filter(([path]) => prefix.startsWith(path)));
        next.set(prefix, rows.flatMap(row => row.kind === 'folder' ? [row.prefix] : []));
        return next;
      });
    } catch (e) {
      if (call.signal.aborted || expired(e)) return;
      if (e instanceof WorkspaceError && e.code === 'CURSOR_INVALID' && prior) {
        void load(prefix, undefined, '페이지가 만료되어 처음부터 다시 불러왔습니다.');
        return;
      }
      const denied = e instanceof WorkspaceError && (e.status === 403 || e.status === 404);
      if (denied) clear();
      setList({ ...(!denied && prior ? prior : empty(prefix)), loading: false, denied, error: message(e) });
    }
  }

  async function inspect(key: string, versionId?: string, entry?: ObjectEntry) {
    statCall.current?.abort();
    const call = new AbortController();
    statCall.current = call;
    const target = { key, versionId, entry };
    setDetail(target);
    try {
      const data = await client.statObject(workspaceId, { key, versionId }, call.signal);
      if (!call.signal.aborted) setDetail({ ...target, data });
    } catch (e) {
      if (call.signal.aborted || expired(e)) return;
      if (e instanceof WorkspaceError && (e.status === 403 || e.status === 404) && !list.denied) {
        // 상세 권한과 목록 권한은 독립적이다. 이미 보인 목록도 다시 확인한다.
        clear();
        void load(list.prefix, undefined, message(e));
      } else {
        setDetail({ ...target, error: message(e) });
      }
    }
  }

  useEffect(() => {
    void load(rootPrefix);
    return () => {
      listCall.current?.abort();
      statCall.current?.abort();
    };
  }, [client, workspaceId, rootPrefix]);

  return { list, detail, load, inspect, close, folders, selected, setSelected };
}
