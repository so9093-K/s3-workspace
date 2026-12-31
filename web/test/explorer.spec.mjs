import { test, expect } from '@playwright/test';

const team = { id: 'team', name: '공유', rootPrefix: 'files/', bucket: 'sample' };
const folder = { kind: 'folder', prefix: 'files/a/' };
const object = { kind: 'object', key: 'files/a', size: 0 };
const first = { prefix: 'files/', entries: [folder, object], nextCursor: 'a+/=' };
const failure = (route, status, code) => route.fulfill({ status, json: { code, requestId: 'test' } });
const button = (page, name) => page.getByRole('button', { name, exact: true });

async function connect(page, handler, spaces = [team]) {
  await page.route('**/v1/**', route => {
    const r = route.request();
    if (r.method() === 'GET') return route.fulfill({ json: { workspaces: spaces } });
    return handler(route, r.postDataJSON(), r.url().endsWith('/stat'));
  });
  await page.goto('/');
  await page.getByLabel('제품 토큰').fill('temporary');
  await button(page, '연결하기').click();
}

test('필터, 정렬, 추가 조회 실패와 재시도 후에도 선택한 원본 키만 복사한다', async ({ page }) => {
  const key = 'files/문서 + %2F\n.csv';
  let calls = 0;
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async value => { window.copied = value; } },
  }));
  await connect(page, (route, body) => {
    if (!body.cursor) return route.fulfill({ json: first });
    expect(body).toEqual({ prefix: 'files/', cursor: 'a+/=' });
    if (!calls++) return failure(route, 503, 'STORAGE_UNAVAILABLE');
    return route.fulfill({ json: { prefix: body.prefix, entries: [object, { ...object, key }] } });
  });
  await page.getByLabel('표시 항목 선택').check();
  await page.getByLabel('이름 필터').fill('문서');
  await expect(page.getByText('불러오지 않은 항목이 남아 있습니다.')).toBeVisible();
  await button(page, '더 불러오기').click();
  await button(page, '다시 시도').click();
  await expect(page.getByText(/숨김 2개/)).toBeVisible();
  await expect(page.getByLabel('표시 항목 선택')).not.toBeChecked();
  await page.getByLabel('표시 항목 선택').check();
  await page.getByLabel('이름 필터').clear();
  await button(page, '이름').click();
  await expect(page.locator('tbody tr')).toHaveCount(3);
  await button(page, '키 2개 복사').click();
  expect(await page.evaluate(() => JSON.parse(window.copied))).toEqual([object.key, key]);
});

test('커서 만료 후 새 첫 페이지로 교체한다', async ({ page }) => {
  let count = 0;
  await connect(page, (route, body) => body.cursor ? failure(route, 409, 'CURSOR_INVALID') :
    route.fulfill({ json: count++ ? { prefix: 'files/', entries: [] } : first }));
  await page.getByLabel('a 객체 선택').check();
  await button(page, '더 불러오기').click();
  await expect(page.getByText('빈 폴더')).toBeVisible();
  await expect(page.getByText(/페이지가 만료/)).toBeVisible();
  await expect(page.getByText(/개 선택/)).toHaveCount(0);
});

test('목록 접근이 거부되어도 직접 원본 키와 버전으로 조회한다', async ({ page }) => {
  await connect(page, (route, body, stat) => {
    if (!stat) return failure(route, 403, 'ACCESS_DENIED');
    expect(body).toEqual({ key: 'files/a', versionId: 'V1' });
    return route.fulfill({ json: { ...body, size: 7 } });
  });
  await page.getByLabel('원본 객체 키').fill('files/a');
  await page.getByLabel('버전 ID').fill('V1');
  await button(page, '조회').click();
  await expect(page.getByText('고정 버전')).toBeVisible();
  await expect(page.locator('code')).toHaveText('files/a');
});

test('상세 거부 시 목록 재검증, 권한 회수 시 이전 행과 선택 폐기', async ({ page }) => {
  let calls = 0;
  await connect(page, (route, body, stat) => {
    if (stat || ++calls === 3) return failure(route, 403, 'ACCESS_DENIED');
    return route.fulfill({ json: first });
  });
  await page.getByLabel('a 객체 선택').check();
  await button(page, 'a 상세 열기').click();
  await expect(page.getByText(/접근 권한이 없습니다/)).toBeVisible();
  await expect(page.getByLabel('a 객체 선택')).not.toBeChecked();
  await button(page, 'a 상세 열기').click();
  await expect(page.getByText('원본 키로 상세 조회')).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(0);
  await expect(page.locator('code')).toHaveCount(0);
});

test('401이면 세션을 지우고 재연결을 요구한다', async ({ page }) => {
  await connect(page, (route, body, stat) => stat ? failure(route, 401, 'UNAUTHENTICATED') :
    route.fulfill({ json: first }));
  await button(page, 'a 상세 열기').click();
  await expect(page.getByLabel('제품 토큰')).toHaveValue('');
  await expect(page.locator('tbody tr')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
});

test('좁은 화면의 포커스 복귀와 키보드 탐색, 수동 복사', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 660 });
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await connect(page, (route, body, stat) => route.fulfill({
    json: stat ? { key: body.key, size: 2 } : body.prefix === 'files/' ? first :
      { prefix: body.prefix, entries: [{ ...object, key: body.prefix }] },
  }));
  await button(page, '탐색 열기').click();
  await page.keyboard.press('Escape');
  await expect(button(page, '탐색 열기')).toBeFocused();
  await button(page, 'a 폴더 열기').press('Enter');
  const open = button(page, '접두사와 같은 키 상세 열기');
  await open.press('Enter');
  await button(page, '원본 키 복사').click();
  await expect(page.getByLabel('직접 복사')).toHaveValue('files/a/');
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();
  await button(page, '모든 파일').click();
  await expect(button(page, 'a 폴더 열기')).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test('워크스페이스 변경 뒤 이전 상세 응답을 표시하지 않는다', async ({ page }) => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  await connect(page, async (route, body, stat) => {
    if (stat) {
      await waiting;
      return route.fulfill({ json: { key: body.key, size: 4 } });
    }
    return route.fulfill({ json: body.prefix === 'files/' ? first : { prefix: '', entries: [] } });
  }, [team, { ...team, id: 'second', name: '개인', rootPrefix: '' }]);
  await page.getByText('공유', { exact: false }).first().click();
  const request = page.waitForRequest('**/objects/stat');
  await button(page, 'a 상세 열기').click();
  await request;
  await page.getByRole('combobox').selectOption('second');
  await expect(page.getByText('빈 폴더')).toBeVisible();
  release();
  await expect(page.locator('code')).toHaveCount(0);
  await button(page, '연결 해제').click();
  await expect(page.getByLabel('제품 토큰')).toHaveValue('');
});

test('직접 조회 입력이 바뀌면 이전 키의 상세와 복사 버튼을 지운다', async ({ page }) => {
  await connect(page, (route, body, stat) => stat
    ? route.fulfill({ json: { ...body, size: 1 } })
    : failure(route, 403, 'ACCESS_DENIED'));
  const key = page.getByLabel('원본 객체 키');
  await key.fill('files/a');
  await button(page, '조회').click();
  await expect(page.locator('code')).toHaveText('files/a');
  await key.fill('files/b');
  await expect(button(page, '원본 키 복사')).toHaveCount(0);
  await button(page, '조회').click();
  await expect(page.locator('code')).toHaveText('files/b');
  await page.getByRole('main').locator('.lookup').getByLabel('버전 ID').fill('old');
  await expect(page.locator('code')).toHaveCount(0);
});

test('응답을 기다리는 동안 선택이 바뀌면 다른 키에 복사 완료를 표시하지 않는다', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: () => new Promise(resolve => { window.finishCopy = resolve; }) },
  }));
  await connect(page, route => route.fulfill({ json: {
    prefix: first.prefix, entries: [object, { ...object, key: 'files/b' }],
  } }));
  await page.getByLabel('a 객체 선택').check();
  await button(page, '키 1개 복사').click();
  await page.getByLabel('b 객체 선택').check();
  await page.evaluate(() => window.finishCopy());
  await expect(button(page, '키 2개 복사')).toBeVisible();
  await expect(page.getByText('복사 완료')).toHaveCount(0);
});
