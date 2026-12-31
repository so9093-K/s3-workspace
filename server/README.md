# 워크스페이스 조회 서버

등록된 워크스페이스 목록, 한 단계 폴더 탐색과 객체 메타데이터를 제공한다. 로컬 개발용 서버는 `127.0.0.1`에서만 수신한다. 객체 본문 전송과 쓰기는 지원하지 않는다.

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

## 검증

`server/`에서 `go test ./...`로 단위 시험을 실행한다. Linux CI는 `go vet ./...`와 `go test -race ./...`를 추가로 실행한다. [RustFS 통합 시험](../integration_tests/README.md)은 저장소 재기동 후 임시 서버를 빌드하고 별도 사용자로 계약을 검증한다.

[OpenAPI](../api/openapi.yaml) · [탐색 및 오류 처리](../docs/architecture/explorer.md) · [접근 권한](../docs/security/README.md)
