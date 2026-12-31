# 워크스페이스 서버

등록된 워크스페이스 목록, 한 단계 폴더 탐색과 객체 메타데이터를 제공한다. 로컬 개발용 서버는 `127.0.0.1`에서만 수신한다. 기본 설정은 읽기 전용이다. 전송을 활성화하면 제품 API가 세션과 서명을 관리하며 클라이언트가 저장소와 직접 본문을 주고받는다.

## 로컬 실행

[개발용 RustFS](../integration_tests/README.md)의 Compose 초기화 또는 재기동 후 [Go 모듈](go.mod)에 명시된 도구 체인과 Python 3을 사용한다. 아래 예제는 저장소 루트에서 시작한다. 토큰은 현재 셸의 환경 변수로만 전달한다.

### Bash 또는 Zsh

```sh
cd server
export WORKSPACE_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
go run . -config workspace.example.json
```

### PowerShell

```powershell
Set-Location server
$env:WORKSPACE_TOKEN = python -c "import secrets; print(secrets.token_hex(32))"
go run . -config workspace.example.json
```

기본 포트는 8080이다. `-port 0`으로 시작하면 할당된 루프백 주소가 표준 출력에 기록된다. RustFS를 직접 실행한 환경에서는 [예제](workspace.example.json)를 `server/workspace.json`으로 복사하고 자격 증명 경로를 `../.local/rustfs-native/credentials`로 변경한다. 저장소 포트가 다르면 엔드포인트도 변경한다.

## 조회 예제

서버와 동일한 제품 토큰을 주입한 클라이언트에서 실행한다. 아래 예제는 기본 포트와 예제 데이터를 사용한다. `WORKSPACE_TOKEN`은 서버를 실행한 셸에서 생성되며 다른 셸로 자동 전달되지 않는다.

```python
import json
import os
from urllib.request import Request, urlopen

def query(path, body=None):
    request = Request(
        "http://127.0.0.1:8080/v1/workspaces" + path,
        data=None if body is None else json.dumps(body).encode(),
        headers={
            "Authorization": "Bearer " + os.environ["WORKSPACE_TOKEN"],
            "Content-Type": "application/json",
        },
    )
    with urlopen(request, timeout=20) as response:
        return json.load(response)

print(query(""))
page = query("/local/entries/list", {"prefix": "files/문서/"})
for item in page["entries"]:
    if item["kind"] == "object":
        print(query("/local/objects/stat", {"key": item["key"]}))
```

## 설정과 권한

- 각 워크스페이스는 한 버킷과 명시적인 루트 접두사를 사용한다. 버킷 전체를 허용할 때만 빈 접두사를 설정한다. 주소 지정은 기본 가상 호스트 방식 또는 `pathStyle: true`를 사용한다. HTTP 저장소는 루프백 IP만 허용한다.
- `credentialsFile`의 상대 경로는 설정 파일 디렉터리를 기준으로 해석한다. 지정한 프로필의 정적 S3 키와 선택적 세션 토큰만 사용한다. 개발용 관리자 키는 서버에 제공하지 않는다.
- `tokenEnv`는 사용자별 제품 토큰의 환경 변수 이름이다. 토큰은 사용자 간 중복 없이 최소 32자의 무작위 값을 사용한다. 설정, 프로필, 토큰과 권한 변경은 재시작 시 적용된다. 자동 만료와 외부 인증 기관 연동은 제공하지 않는다.
- `grants`에서 워크스페이스별로 목록은 `list`, 상세는 `stat`으로 허용한다. 고정 버전 조회에는 `stat`과 `version`, 연결의 `versions: true` 및 저장소의 해당 버전 읽기 권한이 모두 필요하다.
- JSON 요청 본문은 16 KiB까지 허용한다. 다음 페이지는 같은 접두사와 페이지 크기에 응답의 커서를 전달한다. 커서는 5분 동안 사용자별 최대 128개, 전체 최대 2,048개를 보관한다. 한도 초과 시 오래된 커서부터 제거한다. 만료 또는 재시작 후에는 첫 페이지부터 다시 조회한다.

## 전송 세션 설정

전송에는 단일 서버 전용 로컬 SQLite DB가 필요하다. [예제 설정](workspace.example.json)과 개발용 읽기 계정에는 전송 권한이 없다. 해당 저장소에서 [필요한 연산](../docs/compatibility/README.md#wiki-rustfs)을 검증한 경우에만 작업별로 활성화한다.

1. `server/`에서 `go run . -init-transfer-db sessions.sqlite`를 한 번 실행한다. 기존 파일은 덮어쓰지 않는다. DB 디렉터리와 백업의 접근을 서버 계정으로 제한한다.
2. `workspace.json` 최상위에 `"transferDB": "sessions.sqlite"`를 추가한다. 상대 경로는 설정 파일 기준이다. 누락·손상·미지원 버전 또는 중복 사용 시 서버 기동을 거절한다.
3. 대상 워크스페이스에 `"transfers": {"generation": "g1", "download": true}`를 추가하고 허용할 사용자의 해당 워크스페이스 `grants`에 `download`를 추가한다. 고정 버전은 기존 버전 조회 조건도 충족해야 한다.
4. 업로드는 같은 자격 증명 파일에 별도 키의 쓰기 프로필을 둔다. 예를 들어 `transfers`에 `"writerProfile": "workspace-writer", "create": true`를 추가하고 사용자에게 `create`를 부여한다. 기존 객체 교체는 양쪽 모두 `replace`를 별도로 지정한다. 쓰기 프로필에는 대상 접두사 안에서만 `s3:PutObject`, `s3:GetObject`, `s3:ListMultipartUploadParts`, `s3:AbortMultipartUpload`를 허용한다.

연결 대상을 재구성하면 `generation`을 변경한다. 이전 세션은 새 대상에서 재개하거나 정리할 수 없다. 계정 ID를 다른 사용자에게 재할당하지 않는다. 백업은 서버를 정지한 상태에서 만든다. DB에 객체 키와 업로드 식별자가 포함된다. 완료 이력과 중복 방지 키를 자동 삭제하지 않으므로 디스크 사용량을 감시한다.

세션은 24시간 동안 유효하며 구간 서명은 최대 5분이다. 정지·권한 회수 직후에도 기존 서명은 만료 시점까지 사용할 수 있다. 파트당 16 MiB, 최대 10,000개로 제한한다. 서명 경로가 변할 수 있는 단독 `.` 및 `..` 조각은 전송할 수 없다. 원격 완료를 입증하지 못하면 `verifying` 상태를 유지한다. [정리와 복구 기준](../docs/deployment/README.md#wiki-transfer-ops)을 따른다.

## 검증

`server/`에서 `go test ./...`로 단위 시험을 실행한다. Linux CI는 `go vet ./...`와 `go test -race ./...`를 추가로 실행한다. [RustFS 통합 시험](../integration_tests/README.md)은 저장소 재기동 후 임시 서버를 빌드하고 별도 사용자로 계약을 검증한다.

[OpenAPI](../api/openapi.yaml) · [탐색 및 오류 처리](../docs/architecture/explorer.md) · [접근 권한](../docs/security/README.md)
