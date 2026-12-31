# RustFS 로컬 개발 환경

단일 노드와 전용 볼륨으로 구성한 개발용 S3 저장소. 엔드포인트는 호스트의 루프백 주소만 사용하고 관리 콘솔은 비활성화한다. 외부 버킷 연결과 운영 배포는 지원 범위에서 제외한다.

## 실행 조건

- [uv](https://docs.astral.sh/uv/getting-started/installation/)와 Python 3.11 이상. 의존성은 [잠금 파일](uv.lock)로 관리한다.
- [RustFS CLI 0.1.40](https://github.com/rustfs/cli/releases/tag/v0.1.40)의 `rc` 실행 파일을 PATH에 등록한다. 초기화 및 통합 시험에서 IAM 사용자와 정책을 설정한다.
- 기본 실행 환경은 Linux 컨테이너를 구동하는 Docker와 Compose다. [Compose 설정](../compose.yaml)은 RustFS 1.1.0의 이미지 다이제스트를 고정한다.
- 직접 실행 시 [RustFS 1.1.0](https://github.com/rustfs/rustfs/releases/tag/1.1.0)의 `rustfs` 실행 파일을 PATH에 등록한다.

## 초기화와 재기동

저장소 루트에서 개발 환경 디렉터리로 이동한다. 아래 명령의 기준 디렉터리는 모두 `integration_tests/`다.

```sh
cd integration_tests
uv run --locked rustfs.py init
```

`init`은 관리자와 읽기 계정의 키를 무작위로 생성하고 전용 볼륨에 버킷, 예제 객체, [읽기 정책](reader-policy.json)을 설정한다. 초기화가 중단되면 같은 명령으로 재시도할 수 있다. 기존 객체는 교체하지 않는다. 완료된 환경에서는 재초기화를 거부한다.

```sh
uv run --locked rustfs.py stop
uv run --locked rustfs.py up
```

`stop`은 컨테이너만 중지한다. `up`은 계정과 객체를 새로 만들지 않고 목록과 첫 객체의 읽기 권한을 확인한다. 포트를 변경할 때는 `init` 또는 `up`에 `--port 19000`을 지정한다.

직접 실행은 `init`, `up`에 `--native`를 추가한다. 프로세스는 포그라운드에서 실행되며 Ctrl+C로 종료한다. 직접 실행 중에는 같은 개발 환경에 대한 추가 기동을 차단한다. 이미 사용 중인 포트는 다른 포트로 변경해야 한다.

## S3 클라이언트 연결

- 기본 엔드포인트는 `http://127.0.0.1:9000`, 리전은 `us-east-1`, 주소 형식은 path-style이다.
- `workspace-reader` 프로필은 `s3://workspace-dev/files/` 이하의 목록과 객체 읽기만 허용한다. 목록 요청에는 `files/`로 시작하는 접두사가 필요하다.
- Compose의 로컬 설정은 저장소 루트의 `.local/rustfs/`, 직접 실행의 설정과 데이터는 `.local/rustfs-native/`에 저장한다. 두 환경은 서로 다른 계정과 데이터를 사용한다.
- `credentials`는 AWS 공유 자격 증명 형식의 읽기 프로필이다. `admin.json`에는 관리자 키와 Compose 프로젝트 식별자가 들어 있다. 두 파일은 평문이다. POSIX에서는 설정 디렉터리에 0700, 키 파일에 0600을 적용한다. Windows에서는 사용자 전용 디렉터리에 보관한다. Compose 볼륨을 유지하려면 해당 설정도 보존한다.

다음 예제는 Compose 기본 포트에서 실행 중인 저장소를 조회한다. 직접 실행 시 자격 증명 경로를 `../.local/rustfs-native/credentials`로 변경한다.

```python
import os
import boto3

os.environ["AWS_SHARED_CREDENTIALS_FILE"] = "../.local/rustfs/credentials"
session = boto3.Session(profile_name="workspace-reader")
s3 = session.client("s3", endpoint_url="http://127.0.0.1:9000", region_name="us-east-1")
page = s3.list_objects_v2(Bucket="workspace-dev", Prefix="files/", Delimiter="/")
print(page.get("CommonPrefixes", []))
print([obj["Key"] for obj in page.get("Contents", [])])
```

## 통합 시험

로컬 설정과 기동 예외 검사는 서버 없이 실행한다. 두 번째 명령은 Compose로 저장소를 기동한다.

```sh
uv run --locked python -m unittest
uv run --locked rustfs.py test
```

직접 실행 시험은 `uv run --locked rustfs.py test --native`를 사용한다. 각 시험은 임시 계정과 임의 포트, 독립된 Compose 프로젝트 또는 임시 디렉터리를 사용한다. 정상 종료 및 예외 처리 시 시험용 볼륨만 제거한다.

1. 전용 버킷과 예제 객체 생성 후 한 건씩 페이지를 순회한다. 하위 폴더, 빈 목록, 대소문자·한글·공백·더하기 기호가 포함된 키와 내용을 대조한다.
2. 전체 버킷 목록, 접두사 없는 목록, 다른 접두사의 목록과 읽기, 객체 교체 및 삭제가 각각 `403 AccessDenied`인지 검사한다.
3. 같은 볼륨으로 재기동한 뒤 초기화 없이 두 검사를 반복한다.

## 제품 API 통합 시험

[Go 도구 체인](../server/go.mod)이 필요한 선택 시험이다. 기존 재시작 시험에 이어 임시 서버와 별도 버전 관리 버킷을 만든다. 읽기 전용 사용자로 목록·상세 응답을 Boto3 및 OpenAPI와 대조하고, 접근 범위, 커서 재사용과 이전 버전 삭제 후의 조회 결과를 확인한다. 시험용 버킷은 개발 계정과 분리한다.

[전송 시험](check_transfers.py)은 이 임시 환경에서만 쓰기 프로필을 발급한다. 직접 서명 요청, API 재시작 후 파트 대조, 두 사용자 사이의 세션 격리, 빈 파일과 멀티파트의 조건부 완료 및 충돌 후 정리를 검증한다. 개발용 프로필과 정책은 변경하지 않는다.

```sh
uv run --locked --group api rustfs.py test --api
```

직접 실행 환경에서는 `--native`를 추가한다.

[개발 및 검증 기준](../docs/development/README.md) · [접근 경로별 권한](../docs/security/README.md#wiki-permissions)
