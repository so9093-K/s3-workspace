import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceClient, WorkspaceError } from '@s3-workspace/sdk';

const options = { baseUrl: 'https://storage.example', getToken: () => 'fixture' };
const client = fetch => createWorkspaceClient({ ...options, fetch });
const reply = data => client(async () => Response.json(data));
const contract = { name: 'WorkspaceError', kind: 'contract' };

test('요청별 토큰, 경로와 전송 정책', async () => {
  let token = 'first';
  const sdk = createWorkspaceClient({ ...options, getToken: () => token, fetch: async request => {
    assert.equal(request.headers.get('Authorization'), 'Bearer ' + token);
    assert.equal(request.url, options.baseUrl + '/v1/workspaces');
    assert.equal(request.redirect, 'error');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.cache, 'no-store');
    return Response.json({ workspaces: [] });
  } });
  await sdk.listWorkspaces();
  token = 'second';
  await sdk.listWorkspaces();
  for (const baseUrl of ['http://not-local.example', 'https://a:b@example.org', 'https://example.org/?q=x', 'file:///']) {
    assert.throws(() => createWorkspaceClient({ ...options, baseUrl }), { kind: 'input' });
  }
  await assert.rejects(reply({ workspaces: [{ id: 'x' }] }).listWorkspaces(), contract);
});

test('접두사 생략, 빈 접두사, 빈 중간 페이지와 원본 커서', async () => {
  const requests = [];
  const sdk = client(async r => {
    assert.equal(r.method, 'POST');
    const body = await r.json();
    requests.push(body);
    return Response.json({ prefix: body.prefix ?? 'files/', entries: [], nextCursor: body.cursor ? undefined : 'a+/=' });
  });
  const page = await sdk.listEntries('team');
  await sdk.listEntries('team', { cursor: page.nextCursor });
  await sdk.listEntries('team', { prefix: '' });
  assert.deepEqual(requests, [{}, { cursor: 'a+/=' }, { prefix: '' }]);
});

test('폴더와 동일한 이름의 객체, 접두사 자체와 빈 경로 조각을 보존한다', async () => {
  const entries = [
    { kind: 'folder', prefix: 'f/a/' }, { kind: 'folder', prefix: 'f//' },
    { kind: 'object', key: 'f/a', size: 0 }, { kind: 'object', key: 'f/', size: 1 },
  ];
  const page = { prefix: 'f/', entries };
  assert.deepEqual(await reply(page).listEntries('id'), page);
  for (const item of [
    { kind: 'link' }, { kind: 'folder', prefix: 'f/' }, { kind: 'folder', prefix: 'f/a/b/' },
    { kind: 'object', key: 'f/x/y', size: 1 }, { kind: 'object', key: 'other', size: 0 },
    { kind: 'object', key: 'f/a', size: 2 ** 53 }, null,
  ]) {
    await assert.rejects(reply({ ...page, entries: [...entries, item] }).listEntries('id'), contract);
  }
  for (const request of [{ prefix: '' }, { limit: 2 }, { cursor: 'prior' }]) {
    await assert.rejects(reply({ ...page, nextCursor: 'prior' }).listEntries('id', request), contract);
  }
});

test('키와 고정 버전 왕복, 버전 대체 거부', async () => {
  const request = { key: 'files//../문서 + %2F\n가', versionId: 'a+/=' };
  const sdk = client(async r => {
    assert.deepEqual(await r.json(), request);
    return Response.json({ ...request, size: 0 });
  });
  assert.equal((await sdk.statObject('local', request)).key, request.key);
  for (const change of [{ key: 'other' }, { versionId: undefined }, { versionId: 'null' }, { size: -1 }]) {
    await assert.rejects(reply({ ...request, size: 1, ...change }).statObject('id', request), contract);
  }
});

test('잘못된 입력과 사전 취소는 전송하지 않는다', async () => {
  let calls = 0;
  const sdk = client(async () => { calls++; throw new Error(); });
  for (const request of [{ limit: 0 }, { limit: 1001 }, { prefix: 'a' }, { cursor: '' }]) {
    await assert.rejects(sdk.listEntries('id', request), { kind: 'input' });
  }
  await assert.rejects(sdk.listEntries('..'), { kind: 'input' });
  await assert.rejects(sdk.statObject('id', { key: 'a', versionId: 'null' }), { kind: 'input' });
  await assert.rejects(sdk.listWorkspaces(AbortSignal.abort()), { kind: 'cancelled' });
  assert.equal(calls, 0);
});

test('취소를 무시한 전송 함수의 늦은 응답도 폐기한다', async () => {
  const controller = new AbortController();
  const sdk = client(async () => {
    controller.abort();
    return Response.json({ workspaces: [] });
  });
  await assert.rejects(sdk.listWorkspaces(controller.signal), { kind: 'cancelled' });
});

test('네트워크, HTTP, 계약 오류를 구분하고 원문을 제외한다', async () => {
  const sdk = client(async () => Response.json({
    code: 'ACCESS_DENIED', requestId: 'abc-123', message: 'sensitive',
  }, { status: 403 }));
  await assert.rejects(sdk.listWorkspaces(), e => {
    assert.ok(e instanceof WorkspaceError);
    assert.equal(e.status, 403);
    assert.equal(e.code, 'ACCESS_DENIED');
    assert.equal(e.requestId, 'abc-123');
    assert.doesNotMatch(JSON.stringify(e), /fixture|sensitive/);
    return e.kind === 'http';
  });
  await assert.rejects(client(async () => { throw Error('secret'); }).listWorkspaces(), { kind: 'network' });
  await assert.rejects(client(async () => new Response('bad', { status: 401 })).listWorkspaces(), { kind: 'http', status: 401 });
  await assert.rejects(client(async () => new Response('bad')).listWorkspaces(), contract);
});

test('요청 본문 오타와 잘못된 타입을 루트 또는 최신본 조회로 대체하지 않는다', async () => {
  let sent = 0;
  const sdk = client(async () => { sent++; return Response.json({}); });
  for (const body of [null, [], 'files/', { Prefix: 'files/' }, { prefix: '', pageSize: 5 }]) {
    await assert.rejects(sdk.listEntries('team', body), { name: 'WorkspaceError', kind: 'input' });
  }
  for (const body of [null, undefined, { key: 'files/a', versionID: 'fixed' }]) {
    await assert.rejects(sdk.statObject('team', body), { name: 'WorkspaceError', kind: 'input' });
  }
  assert.equal(sent, 0);
});
