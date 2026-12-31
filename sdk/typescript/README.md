# TypeScript SDK

브라우저와 Node.js가 공유하는 읽기 전용 ESM 클라이언트다. 저장소 루트에서 Node.js 24와 npm 11로 `npm ci --ignore-scripts`, `npm run build -w sdk/typescript`를 실행하면 워크스페이스에서 가져올 수 있다. 외부 레지스트리에는 배포하지 않는다.

## Node.js 예제

[조회 서버](../../server/README.md)의 제품 토큰을 실행 환경에 주입한다. 파일은 저장소 루트에 `.mjs`로 저장해 실행한다.

```js
import { createWorkspaceClient } from '@s3-workspace/sdk';

const client = createWorkspaceClient({
  baseUrl: 'http://127.0.0.1:8080',
  getToken: () => process.env.WORKSPACE_TOKEN,
});
const { workspaces } = await client.listWorkspaces();
const workspace = workspaces.find(item => item.id === 'local');
if (!workspace) throw new Error('local 워크스페이스 없음');

const signal = AbortSignal.timeout(15000);
const first = await client.listEntries(workspace.id, { prefix: 'files/문서/' }, signal);
const entry = first.entries.find(item => item.kind === 'object');
if (entry) {
  const info = await client.statObject(workspace.id, { key: entry.key }, signal);
  console.log(info.size);
}
```

## 호출 규칙

- `baseUrl`은 경로가 없는 HTTPS 출처다. 로컬 HTTP는 `127.0.0.1`, `[::1]`, `localhost`에서 허용한다. 브라우저에서는 동일 출처의 `location.origin`을 사용한다.
- `getToken`은 요청마다 제품 토큰 문자열을 반환한다. 선택적 `fetch`는 인증 헤더를 포함한 Request를 받으므로 신뢰하는 전송 함수만 지정한다.
- 요청 본문에는 명세에 정의된 필드만 사용한다. 알 수 없는 필드가 있으면 전송 전에 `input` 오류를 반환한다.
- 접두사를 생략하면 워크스페이스 루트를 사용한다. 빈 문자열은 버킷 전체의 루트다. 다음 페이지는 같은 접두사와 페이지 크기에 `cursor: first.nextCursor`를 지정한다. 커서가 없으면 순회를 끝낸다.
- 고정 버전은 `statObject`의 두 번째 인자에 `{ key, versionId }`를 전달한다. 버전 목록과 객체 본문은 제공하지 않는다.
- 실패 시 `WorkspaceError.kind`로 입력, 토큰 공급, 취소, 네트워크, HTTP, 응답 계약 오류를 구분한다. 예상한 API 오류에는 `status`, `code`, `requestId`가 포함된다. HTTP 중계 계층의 오류에는 제품 코드와 요청 ID가 없을 수 있다.

[OpenAPI](../../api/openapi.yaml) · [생성 및 시험](../../docs/development/README.md#wiki-web-tests)
