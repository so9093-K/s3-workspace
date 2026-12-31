# S3 Workspace

S3 호환 저장소를 위한 오픈소스 파일 관리 프로젝트

[웹 탐색기](web/README.md)와 [TypeScript SDK](sdk/typescript/README.md)에서 폴더 단위 목록과 객체 메타데이터를 조회할 수 있다. 현재 제공 범위는 읽기 전용이다.

## 로컬 실행

1. [RustFS 개발 환경](integration_tests/README.md) 초기화
2. [조회 서버](server/README.md) 실행
3. [웹 탐색기](web/README.md) 실행 및 제품 토큰으로 연결

## 설계 목표

- 웹 UI에서 폴더 단위로 파일 탐색 및 관리
- 기존 S3 도구와 SDK에서 동일한 버킷과 객체 키 사용
- 저장소 연결 시 원본 데이터와 기존 경로 보존

## 문서

- [조회 API 명세](api/openapi.yaml)
- [프로젝트 정체성](docs/vision/PLATFORM_IDENTITY.md)
- [기술 설계 위키](docs/README.md)
- [개발 및 검증 기준](docs/development/README.md)
- [변경 이력](CHANGELOG.md)

## 라이선스

[Apache License 2.0](LICENSE)
