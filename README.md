# S3 Workspace

S3 호환 저장소를 위한 오픈소스 파일 관리 프로젝트

**상태** · [로컬 RustFS 개발 환경과 S3 통합 시험](integration_tests/README.md) 제공 · 웹 UI와 제품 API는 설계 단계

## 설계 목표

- 웹 UI에서 폴더 단위로 파일 탐색 및 관리
- 기존 S3 도구와 SDK에서 동일한 버킷과 객체 키 사용
- 저장소 연결 시 원본 데이터와 기존 경로 보존

## 문서

- [프로젝트 정체성](docs/vision/PLATFORM_IDENTITY.md)
- [기술 설계 위키](docs/README.md)
- [개발 및 검증 기준](docs/development/README.md)
- [변경 이력](CHANGELOG.md)

## 라이선스

[Apache License 2.0](LICENSE)
