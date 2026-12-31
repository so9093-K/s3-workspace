# S3 Workspace

S3 호환 저장소의 객체를 폴더처럼 탐색하고 파일을 주고받는 오픈소스 프로젝트입니다.

[웹 탐색기](web/README.md)에서 객체의 원본 키와 버전을 확인하고, [TypeScript SDK](sdk/typescript/README.md)로 같은 객체에 접근할 수 있습니다. 기본 설정은 읽기 전용이며 다운로드, 신규 업로드, 기존 파일 교체 권한을 각각 부여할 수 있습니다.

![S3 Workspace 웹 탐색기에서 프로젝트 폴더와 선택한 CSV 파일의 상세 정보, 업로드·다운로드·교체 동작을 표시한 화면](docs/images/workspace.png)

## 로컬 실행

1. [RustFS 개발 환경](integration_tests/README.md) 초기화
2. [워크스페이스 서버](server/README.md) 실행
3. [웹 탐색기](web/README.md) 실행 및 제품 토큰으로 연결

## 파일 전송

- 새 파일은 같은 키의 객체가 있으면 저장을 중단합니다. 파일 교체는 조회한 시점의 ETag가 일치할 때만 진행합니다.
- 업로드가 중단되면 전송 목록에서 원본 파일을 다시 선택해 확인된 구간 다음부터 이어 올릴 수 있습니다.
- 다운로드는 저장 위치를 직접 선택할 수 있는 브라우저에서 지원합니다. 중단한 다운로드는 처음부터 다시 받습니다.

[서버 설정](server/README.md) · [브라우저 전송 조건](web/README.md) · [전송 세션](docs/architecture/transfer-api.md)

## 문서

- [API 명세](api/openapi.yaml)
- [프로젝트 정체성](docs/vision/PLATFORM_IDENTITY.md)
- [기술 설계 위키](docs/README.md)
- [개발 및 검증 기준](docs/development/README.md)
- [변경 이력](CHANGELOG.md)

## 라이선스

[Apache License 2.0](LICENSE)
