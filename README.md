# S3 Workspace

S3 호환 저장소를 위한 오픈소스 파일 관리 프로젝트

**상태** · [로컬 RustFS](integration_tests/README.md) 및 [읽기 전용 조회 서버](server/README.md) 제공 · 웹 UI와 제품 SDK는 설계 단계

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
