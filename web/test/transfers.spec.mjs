import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';

const id = '22f402ef-338b-4689-b0c8-547609f81eee';
const team = { id: 'local', name: '공유', rootPrefix: 'files/', bucket: 'sample' };
const caps = { create: true, replace: true, download: true, checksum: 'SHA256', partSize: 4, maxParts: 10000 };
const item = { key: 'files/a.txt', etag: '"old"', size: 4 };
const digest = value => createHash('sha256').update(value).digest('base64');
const expiresAt = '2030-05-12T10:00:00Z';
const session = { id, expiresAt, ...item, operation: 'download', state: 'active', partSize: 4,
  confirmedBytes: 0, revision: 1 };
const button = (page, name) => page.getByRole('button', { name, exact: true });
const input = (page, value) => page.locator('input[type=file]').setInputFiles({
  name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from(value),
});
const failure = (route, status, code) => route.fulfill({ status, json: { code, requestId: 'test' } });

async function setup(page, handle, permissions = caps) {
  await page.route('**/v1/**', route => {
    const r = route.request();
    const path = new URL(r.url()).pathname.split('/').at(-1);
    const body = r.method() === 'POST' ? r.postDataJSON() : undefined;
    if (path === 'workspaces') return route.fulfill({ json: { workspaces: [team] } });
    if (path === 'capabilities') return route.fulfill({ json: permissions });
    if (path === 'stat') return route.fulfill({ json: { ...item, versionId: body.versionId } });
    if (r.url().endsWith('/entries/list')) return route.fulfill({ json: {
      prefix: team.rootPrefix, entries: [{ ...item, kind: 'object' }],
    } });
    return handle(route, path, body);
  });
  await page.goto('/');
  await page.getByLabel('제품 토큰').fill('test');
  await button(page, '연결하기').click();
  await expect(button(page, '전송 목록')).toBeVisible();
}

test('교체는 최신 객체를 확인한 뒤에만 허용하고 충돌 후 무조건 재시도하지 않는다', async ({ page }) => {
  let requests = 0;
  const current = { ...session, operation: 'replace', sha256: digest(''), size: 0 };
  await setup(page, (route, path, body) => {
    if (path === 'create') {
      requests++;
      expect(body).toMatchObject({ operation: 'replace', etag: item.etag, size: 0, key: item.key });
      return route.fulfill({ json: current });
    }
    if (path === 'complete') return failure(route, 412, 'OBJECT_CHANGED');
    if (path === id) return route.fulfill({ json: { ...current, state: 'conflict', revision: 3 } });
    throw new Error(path);
  }, { ...caps, create: false });
  await expect(button(page, '업로드')).toHaveCount(0);
  await button(page, 'a.txt 상세 열기').click();
  await page.getByLabel('버전 ID', { exact: true }).fill('old');
  await button(page, '버전 조회').click();
  await expect(page.getByText('고정 버전')).toBeVisible();
  await expect(button(page, '파일 교체')).toHaveCount(0);
  await page.getByLabel('버전 ID', { exact: true }).clear();
  await button(page, '버전 조회').click();
  const choose = page.waitForEvent('filechooser');
  await button(page, '파일 교체').click();
  await (await choose).setFiles({ name: 'other.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) });
  expect(requests).toBe(0);
  await button(page, '교체 확인').click();
  await expect(page.getByText(/기존 객체를 유지했습니다/)).toBeVisible();
  expect(requests).toBe(1);
});

test('재개 시 같은 크기의 다른 파일을 거절하고 이미 저장한 파트를 건너뛴다', async ({ page }) => {
  const data = 'abcdef';
  const prior = { ...session, size: 6, operation: 'create', state: 'paused', sha256: digest(data), confirmedBytes: 4 };
  const active = { ...prior, state: 'active', revision: 2 };
  let resumes = 0;
  await setup(page, (route, path, body) => {
    const reply = json => route.fulfill({ json });
    if (route.request().url().endsWith('/parts/list')) return reply({ parts: [
      { number: 1, size: 4, checksum: digest('abcd'), etag: '"first"' },
    ], more: false });
    if (path === 'list') return reply({ sessions: [prior] });
    if (path === 'resume') { resumes++; return reply(active); }
    if (path === 'sign') {
      expect(body).toEqual({ number: 2, checksum: digest('ef') });
      return reply({ url: 'http://127.0.0.1:9000/a?partNumber=2&X-Amz-Signature=fixture', method: 'PUT',
        expiresAt, headers: { 'X-Amz-Checksum-Sha256': body.checksum } });
    }
    if (path === 'confirm') {
      expect(body).toEqual({ number: 2, checksum: digest('ef'), size: 2, etag: '"second"' });
      return reply({ ...active, confirmedBytes: 6 });
    }
    if (path === 'complete') return reply({ ...active, confirmedBytes: 6, revision: 3, state: 'completed' });
    throw new Error(path);
  });
  await page.route('http://127.0.0.1:9000/**', route => {
    expect(route.request().headers().authorization).toBeUndefined();
    expect(route.request().postDataBuffer().toString()).toBe('ef');
    return route.fulfill({ status: 200, headers: { ETag: '"second"', 'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'ETag' } });
  });
  await button(page, '전송 목록').click();
  for (const text of ['abcdxy', data]) {
    const choose = page.waitForEvent('filechooser');
    await button(page, '원본 선택 후 재개').click();
    await (await choose).setFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from(text) });
    if (text !== data) {
      await expect(page.getByRole('alert')).toContainText('최초 원본과 다릅니다');
      expect(resumes).toBe(0);
    }
  }
  await expect(page.getByText('업로드 · 완료')).toBeVisible();
  expect(resumes).toBe(1);
});

for (const mode of ['정상', '범위 무시', '저장 실패', '완료 응답 유실']) {
  test('다운로드 완료 판정 · ' + mode, async ({ page }) => {
    await page.addInitScript(mode => {
      window.saved = { closed: false, aborted: false, content: '' };
      window.showSaveFilePicker = async () => ({ createWritable: async () => ({
        write: async value => { window.saved.content += new TextDecoder().decode(value); },
        close: async () => { if (mode === '저장 실패') throw Error(); window.saved.closed = true; },
        abort: async () => { window.saved.aborted = true; },
      }) });
    }, mode);
    let receipts = 0;
    await setup(page, async (route, path, body) => {
      const reply = json => route.fulfill({ json });
      if (path === 'create') {
        expect(body).toMatchObject({ key: item.key, etag: item.etag, operation: 'download' });
        return reply(session);
      }
      if (path === id) return reply(mode === '완료 응답 유실' && receipts === 1
        ? { ...session, confirmedBytes: 4, state: 'completed', revision: 2 } : session);
      if (path === 'sign') return reply({ method: 'GET', expiresAt, url: 'http://127.0.0.1:9000/a?X-Amz-Signature=fixture',
        headers: { Range: 'bytes=0-3', 'If-Match': item.etag } });
      if (path === 'confirm') {
        expect(await page.evaluate(() => window.saved.closed)).toBe(true);
        expect(body).toEqual({ number: 1, size: 4, checksum: digest('abcd') });
        receipts++;
        return reply({ ...session, confirmedBytes: 4 });
      }
      if (path === 'complete' && mode === '완료 응답 유실') return route.abort();
      if (path === 'complete') return reply({ ...session, confirmedBytes: 4, state: 'completed' });
      throw new Error(path);
    });
    await page.route('http://127.0.0.1:9000/**', route => {
      expect(route.request().headers().authorization).toBeUndefined();
      return route.fulfill({ status: mode === '범위 무시' ? 200 : 206, body: 'abcd',
        headers: { 'Content-Range': 'bytes 0-3/4', ETag: item.etag, 'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Range, ETag' } });
    });
    await button(page, 'a.txt 상세 열기').click();
    await button(page, '다운로드').click();
    if (mode === '정상' || mode === '완료 응답 유실') {
      await expect(page.getByText('다운로드 · 완료')).toBeVisible();
      expect(await page.evaluate(() => window.saved.content)).toBe('abcd');
      expect(receipts).toBe(1);
      await expect(page.getByRole('alert')).toHaveCount(0);
    } else {
      await expect(page.getByRole('alert')).toBeVisible();
      expect(await page.evaluate(() => window.saved.aborted)).toBe(true);
      expect(receipts).toBe(0);
    }
  });
}

test('업로드 이름을 검증하고 허용하지 않은 저장소로 본문을 보내지 않는다', async ({ page }) => {
  let outgoing = false;
  const active = { ...session, operation: 'create', sha256: digest('data') };
  await setup(page, (route, path, body) => {
    if (path === 'create' || path === id) return route.fulfill({ json: active });
    if (path === 'sign') return route.fulfill({ json: { method: 'PUT', expiresAt,
      url: 'https://other.example/a?partNumber=1&X-Amz-Signature=fixture', headers: { 'X-Amz-Checksum-Sha256': body.checksum } } });
    throw new Error(path);
  });
  await page.route('https://other.example/**', route => { outgoing = true; return route.abort(); });
  await input(page, 'data');
  const name = page.getByLabel('저장할 이름');
  await name.fill('../a.txt');
  await expect(button(page, '업로드 시작')).toBeDisabled();
  await name.fill('a.txt');
  await button(page, '업로드 시작').click();
  await expect(page.getByRole('alert')).toContainText('저장소 주소');
  expect(outgoing).toBe(false);
});

test('진행 중 일시 정지와 취소는 각각 확인한 변경 번호를 사용한다', async ({ page }) => {
  const active = { ...session, operation: 'create', sha256: digest('data') };
  const paused = { ...active, state: 'paused', revision: 2 };
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  await setup(page, async (route, path, body) => {
    if (path === 'create' || path === id) return route.fulfill({ json: active });
    if (path === 'sign') {
      await blocked;
      return route.abort();
    }
    if (path === 'pause') {
      expect(body.revision).toBe(1);
      return route.fulfill({ json: paused });
    }
    if (path === 'cancel') {
      expect(body.revision).toBe(2);
      return route.fulfill({ json: { ...paused, state: 'cancelled', revision: 4 } });
    }
    throw new Error(path);
  });
  await input(page, 'data');
  await button(page, '업로드 시작').click();
  await button(page, '일시 정지').click();
  await expect(page.getByText('업로드 · 일시 정지')).toBeVisible();
  release();
  await button(page, '전송 취소').click();
  await expect(page.getByText('업로드 · 취소됨')).toBeVisible();
});

test('모바일에서 저장 수단이 없으면 제한 사유를 표시하고 닫으면 포커스를 복원한다', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.addInitScript(() => { window.showSaveFilePicker = undefined; });
  await setup(page, () => { throw Error(); }, { ...caps, create: false, replace: false });
  await button(page, 'a.txt 상세 열기').click();
  await expect(page.getByText(/저장 위치 선택을 지원하지 않아/)).toBeVisible();
  await expect(button(page, '다운로드')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(button(page, 'a.txt 상세 열기')).toBeFocused();
});

test('다른 탭에서 이미 취소한 전송은 변경 번호 충돌 후 다시 조회한다', async ({ page }) => {
  let attempts = 0;
  await setup(page, (route, path) => {
    if (path === 'list') return route.fulfill({ json: { sessions: [session] } });
    if (path === 'cancel') {
      attempts++;
      return failure(route, 409, 'REVISION_CONFLICT');
    }
    if (path === id) return route.fulfill({ json: { ...session, state: 'cancelled', revision: 3 } });
    throw new Error(path);
  });
  await button(page, '전송 목록').click();
  await button(page, '전송 취소').click();
  await expect(page.getByText('다운로드 · 취소됨')).toBeVisible();
  await expect(button(page, '전송 취소')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(attempts).toBe(1);
});
