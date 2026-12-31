import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, ChevronRight, Folder, Home, LockKeyhole,
  LogOut, Menu, RefreshCw, Search } from 'lucide-react';
import { useTransfers } from './Transfers';
import type { Workspace, WorkspaceClient, TransferClient } from '@s3-workspace/sdk';
import { Brand, bytes, id, label, Panel, Picture, raw, useNarrow, type Entry } from './shared';
import { CopyButton, Lookup, ObjectPanel } from './ObjectPanel';
import { useBrowser } from './useBrowser';

type Column = '이름' | '크기' | '수정일';
type Order = { column: Column; reverse: boolean };
interface Props {
  client: WorkspaceClient & TransferClient;
  workspace: Workspace;
  spaces: Workspace[];
  select: (space: Workspace) => void;
  disconnect: (reason?: string) => void;
}

function ancestors(root: string, prefix: string): string[] {
  const result = [root];
  for (let index = root.length; index < prefix.length; index++) {
    if (prefix[index] === '/') result.push(prefix.slice(0, index + 1));
  }
  return result;
}

function sorted(rows: Entry[], prefix: string, filter: string, order?: Order): Entry[] {
  const visible = rows.filter(item => label(item, prefix).toLowerCase().includes(filter.toLowerCase()));
  if (!order) return visible;
  return visible.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
    let diff = 0;
    if (order.column === '이름') diff = label(a, prefix).localeCompare(label(b, prefix), 'ko');
    else if (a.kind === 'object' && b.kind === 'object') {
      diff = order.column === '크기' ? a.size - b.size :
        (a.lastModified ? Date.parse(a.lastModified) : 0) - (b.lastModified ? Date.parse(b.lastModified) : 0);
    }
    return order.reverse ? -diff : diff;
  });
}

export function Explorer({ workspace, client, spaces, select, disconnect }: Props) {
  const { list, load, detail, inspect, close, selected, setSelected, folders } = useBrowser(client, workspace, disconnect);
  const { prefix, rows, cursor, loading, error, denied, notice } = list;
  const [filter, setFilter] = useState('');
  const [order, setOrder] = useState<Order>();
  const [rail, setRail] = useState(false);
  const mobile = useNarrow('(max-width: 780px)');
  const modal = useNarrow('(max-width: 1050px)');
  const opener = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLElement>(null);
  const positions = useRef(new Map<string, { top: number; child: string }>());
  const pendingFocus = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  const visible = useMemo(() => sorted(rows, prefix, filter, order), [rows, prefix, filter, order]);
  const checked = visible.filter(row => selected.has(id(row))).length;
  const keys = [...selected.values()].flatMap(row => row.kind === 'object' ? [row.key] : []);
  const copyValue = JSON.stringify(keys);
  const trail = ancestors(workspace.rootPrefix, prefix);
  const name = (path: string) => path === workspace.rootPrefix ? '모든 파일' : path.split('/').at(-2) || '빈 경로 조각';

  const transfers = useTransfers({
    client, space: workspace.id, prefix, disconnect, navigate,
    refresh: path => {
      if (path === prefix) void load(path, undefined, selected.size ? '업로드 후 목록을 갱신하고 선택을 해제했습니다.' : undefined);
    },
  });

  function navigate(path: string) {
    setRail(false);
    if (path.startsWith(prefix) && path !== prefix) {
      positions.current.set(prefix, { top: content.current?.scrollTop ?? 0, child: path });
    }
    if (path === prefix) positions.current.delete(path);
    pendingFocus.current = true;
    setFilter('');
    setOrder(undefined);
    void load(path);
  }

  useEffect(() => {
    if (denied || notice) {
      positions.current.clear();
      setFilter('');
    }
    if (pendingFocus.current && !loading) {
      pendingFocus.current = false;
      const previous = positions.current.get(prefix);
      const child = previous && [...(content.current?.querySelectorAll<HTMLButtonElement>('button[data-folder]') ?? [])]
        .find(el => el.dataset.folder === previous.child);
      if (content.current) content.current.scrollTop = child ? previous.top : 0;
      (child ?? heading.current)?.focus({ preventScroll: true });
    }
  }, [loading, prefix, denied, notice]);

  useEffect(() => {
    if (!mobile) setRail(false);
  }, [mobile]);

  function dismiss() {
    close();
    if (opener.current?.isConnected) opener.current.focus();
    else heading.current?.focus();
  }
  useEffect(() => {
    if (detail && !modal) panel.current?.querySelector('button')?.focus({ preventScroll: true });
    if (!detail || modal || rail) return;
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) dismiss();
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [detail?.key, modal, rail]);

  function toggle(entries: Entry[], on: boolean) {
    const next = new Map(selected);
    for (const item of entries) {
      if (on) next.set(id(item), item);
      else next.delete(id(item));
    }
    setSelected(next);
  }

  function branch(path: string, depth: number): ReactNode {
    const current = path === prefix;
    const expanded = prefix.startsWith(path);
    return <div key={path}>
      <button className="tree-node" aria-current={current ? 'page' : undefined} title={path}
        style={{ paddingLeft: 8 + 12 * Math.min(depth, 10) }} onClick={() => navigate(path)}>
        {depth ? <>{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Folder /></> : <Home />}
        <span>{name(path)}</span>
      </button>
      {expanded && folders.get(path)?.map(child => branch(child, depth + 1))}
      {current && cursor && <button className="tree-more" disabled={loading}
        onClick={() => void load(prefix, list)}>다음 페이지 조회</button>}
    </div>;
  }

  const sidebar = <>
    <Brand />
    <label>워크스페이스<select value={workspace.id} onChange={event => {
      const next = spaces.find(item => item.id === event.target.value);
      if (next) select(next);
    }}>{spaces.map(item => <option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}</select></label>
    <h3>폴더</h3>
    <nav aria-label="폴더">{branch(workspace.rootPrefix, 0)}</nav>
    <footer><small>연결 버킷</small><p>{workspace.bucket}</p>
      <button onClick={() => disconnect()}><LogOut />연결 해제</button></footer>
  </>;

  return <div className="workspace">
    {!mobile ? <aside className="rail">{sidebar}</aside> : rail &&
      <Panel modal side="left" title="폴더 탐색" close={() => setRail(false)}>{sidebar}</Panel>}
    <main className="main">
      <header>
        {mobile && <button aria-label="탐색 열기" onClick={() => setRail(true)}><Menu /></button>}
        <nav aria-label="현재 경로">{trail.map((path, i) => <button key={path}
          aria-current={path === prefix ? 'page' : undefined} title={path} onClick={() => navigate(path)}>
          {i ? <ChevronRight size={14} /> : <Home />}{name(path)}
        </button>)}</nav>
        {transfers.header || <span className="badge"><LockKeyhole size={14} />읽기 전용</span>}
      </header>
      <div className="body">
        <section {...transfers.drop} className={transfers.drag ? 'content dropping' : 'content'} aria-label="파일 목록" ref={content}>
          <h1 tabIndex={-1} ref={heading}>{name(prefix)}</h1>
          <p className="path">{workspace.bucket}/{prefix}</p>
          <div className="tools">
            <label className="field"><Search />
              <input type="search" aria-label="이름 필터" placeholder="불러온 항목에서 이름 필터" value={filter}
                disabled={denied} onChange={e => setFilter(e.target.value)} />
            </label>
            <div className="list-actions">
              <button className="outline" aria-label="새로고침" onClick={() => navigate(prefix)}><RefreshCw /><span>새로고침</span></button>
              {transfers.upload}
            </div>
          </div>
          {notice && <p role="status">{notice}</p>}
          {selected.size > 0 && <div className="selection">
            <span role="status">{selected.size}개 선택 · 숨김 {selected.size - checked}개 · 폴더 {selected.size - keys.length}개 제외</span>
            {keys.length > 0 && <CopyButton key={copyValue} title={'키 ' + keys.length + '개 복사'} value={copyValue} />}
            <button onClick={() => setSelected(new Map())}>해제</button>
          </div>}
          {!denied && <table aria-label="항목" aria-busy={loading}>
            <thead><tr>
              <th><input type="checkbox" aria-label="표시 항목 선택" checked={!!checked && checked === visible.length}
                ref={node => { if (node) node.indeterminate = checked > 0 && checked < visible.length; }}
                disabled={!visible.length} onChange={e => toggle(visible, e.target.checked)} /></th>
              {(['이름', '크기', '수정일'] as const).map(column => {
                const active = column === order?.column;
                const Icon = !active ? ArrowUpDown : order.reverse ? ArrowDown : ArrowUp;
                return <th key={column} aria-sort={!active ? 'none' : order.reverse ? 'descending' : 'ascending'}>
                  <button onClick={() => setOrder({ column, reverse: active && !order.reverse })}>{column}<Icon size={14} /></button>
                </th>;
              })}
            </tr></thead>
            <tbody>{visible.map(item => {
              const folder = item.kind === 'folder';
              const title = label(item, prefix);
              const date = !folder && item.lastModified ? new Date(item.lastModified).toLocaleDateString('ko') : '—';
              return <tr key={id(item)} className={!folder && detail?.key === item.key ? 'active' : selected.has(id(item)) ? 'selected' : ''}>
                <td><input type="checkbox" aria-label={title + (folder ? ' 폴더' : ' 객체') + ' 선택'}
                  checked={selected.has(id(item))} onChange={e => toggle([item], e.target.checked)} /></td>
                <td><button className="file" title={raw(item)} data-folder={folder ? item.prefix : undefined}
                  aria-label={title + (folder ? ' 폴더 열기' : ' 상세 열기')} onClick={e => {
                    if (folder) navigate(item.prefix);
                    else {
                      opener.current = e.currentTarget;
                      void inspect(item.key, undefined, item);
                    }
                  }}>
                  <Picture entry={item} /><span><bdi>{title}</bdi><small>{folder ? '폴더' : date}</small></span>
                </button></td>
                <td>{folder ? '—' : bytes(item.size)}</td><td>{date}</td>
              </tr>;
            })}</tbody>
          </table>}
          {error && <div role="alert"><p>{error}</p><button className="outline"
            onClick={() => void load(prefix, cursor ? list : undefined)}>다시 시도</button></div>}
          {denied && <Lookup invalidate={close} open={(key, version) => void inspect(key, version)} />}
          {!visible.length && !loading && !error && <div className="empty">
            <Folder size={34} />
            <h2>{filter ? '일치하는 항목이 없습니다' : cursor ? '표시할 항목이 없습니다' : '빈 폴더'}</h2>
            {cursor && <p>불러오지 않은 항목이 남아 있습니다.</p>}
          </div>}
          {!denied && <div className="foot">
            <span role="status">{loading ? '불러오는 중…' : error && !cursor ? '' :
              (filter ? visible.length + '개 일치 · ' : '') + rows.length + '개 불러옴' + (cursor ? '' : ' · 마지막 페이지')}</span>
            {cursor && !error && <button className="outline" disabled={loading}
              onClick={() => void load(prefix, list)}>더 불러오기 <ChevronDown /></button>}
          </div>}
        </section>
        {detail && <div ref={panel} className="panel-wrap"><Panel title="객체 상세" close={dismiss} modal={modal}>
          <ObjectPanel key={JSON.stringify([detail.key, detail.versionId])} detail={detail} actions={transfers.actions(detail)}
            open={version => void inspect(detail.key, version, detail.entry)} refresh={() => navigate(prefix)} />
        </Panel></div>}
      </div>
    </main>
    {transfers.dialogs}
  </div>;
}
