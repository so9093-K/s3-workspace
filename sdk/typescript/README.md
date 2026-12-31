# TypeScript SDK

브라우저와 Node.js가 공유하는 ESM 클라이언트다. 저장소 루트에서 Node.js 24와 npm 11로 `npm ci --ignore-scripts`, `npm run build -w sdk/typescript`를 실행하면 워크스페이스에서 가져올 수 있다. 외부 레지스트리에는 배포하지 않는다.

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

## 전송 제어

[서버 설정](../../server/README.md)에 따라 허용된 기능을 조회한다. 기존 조회 인터페이스 `WorkspaceClient`는 유지하고 팩터리에서 `TransferClient`도 함께 반환한다.

```js
const allowed = await client.getTransferCapabilities(workspace.id);
if (allowed.download) {
  const { sessions } = await client.listTransfers(workspace.id);
  const paused = sessions.filter(item => item.state === 'paused');
  console.log(paused.length);
}
```

- `createTransfer`는 같은 작업의 응답을 잃었을 때 같은 요청 ID와 입력으로 재호출한다. 업로드 지문은 전체 파일 SHA-256의 Base64 값이다. 재개할 때 파일 지문을 먼저 비교하고 `changeTransfer`의 `resume` 이후 `listTransferParts`로 확인 구간을 읽는다.
- `signTransferPart`가 반환한 URL과 헤더는 로그·캐시에 남기지 않는다. SDK는 객체 본문을 자동 전송하지 않는다. 클라이언트가 별도 요청에서 저장소 출처와 메서드를 대조하고 제품 토큰, 쿠키, 리디렉션 없이 전송한다.
- 업로드는 파트별 체크섬과 응답 ETag, 다운로드는 조건부 범위 응답과 로컬 저장을 확인한 뒤 `confirmTransferPart`로 등록한다. `changeTransfer`의 `complete` 후 `completed`만 성공으로 처리한다. 확인 대기와 변경 번호 충돌은 `getTransfer`로 다시 조회한다.

## 호출 규칙

- `baseUrl`은 경로가 없는 HTTPS 출처다. 로컬 HTTP는 `127.0.0.1`, `[::1]`, `localhost`에서 허용한다. 브라우저에서는 동일 출처의 `location.origin`을 사용한다.
- `getToken`은 요청마다 제품 토큰 문자열을 반환한다. 선택적 `fetch`는 인증 헤더를 포함한 Request를 받으므로 신뢰하는 전송 함수만 지정한다.
- 요청 본문에는 명세에 정의된 필드만 사용한다. 알 수 없는 필드가 있으면 전송 전에 `input` 오류를 반환한다.
- 접두사를 생략하면 워크스페이스 루트를 사용한다. 빈 문자열은 버킷 전체의 루트다. 다음 페이지는 같은 접두사와 페이지 크기에 `cursor: first.nextCursor`를 지정한다. 커서가 없으면 순회를 끝낸다.
- 고정 버전은 `statObject`의 두 번째 인자에 `{ key, versionId }`를 전달한다. 메타데이터 응답에는 객체 본문이 포함되지 않는다.
- 실패 시 `WorkspaceError.kind`로 입력, 토큰 공급, 취소, 네트워크, HTTP, 응답 계약 오류를 구분한다. 예상한 API 오류에는 `status`, `code`, `requestId`가 포함된다. HTTP 중계 계층의 오류에는 제품 코드와 요청 ID가 없을 수 있다.

[OpenAPI](../../api/openapi.yaml) · [생성 및 시험](../../docs/development/README.md#wiki-web-tests)
