# S3 Workspace

S3 Workspace는 기존 S3 호환 저장소에 있는 문서와 분석 데이터를 한 화면에서 찾고, 웹에서 검토한 버전을 코드로 다시 열 수 있게 하는 오픈소스 프로젝트입니다.

**현재 설계 단계입니다.** 이 저장소에는 제품 목표와 개발 기준이 담겨 있습니다. 아직 실행 가능한 서버, 웹 앱, SDK 또는 릴리스는 없습니다.

## 첫 번째 목표

기존 버킷을 읽기 전용으로 연결해 정산 폴더의 계약서와 매출 데이터를 찾습니다. 웹에서 선택한 객체의 키를 복사해 기존 S3 도구로 열고, 같은 버전을 다시 읽을 수 있는지 확인합니다.

버킷에 쓰기 권한이 없어도 이 흐름을 사용할 수 있어야 합니다. [첫 기능의 완료 기준](docs/vision/PLATFORM_IDENTITY.md#wiki-first-slice)에서 예외 상황까지 확인할 수 있습니다.

## 문서 찾기

| 목적 | 시작점 |
| --- | --- |
| 제품의 사용자와 범위 이해 | [제품 정체성](docs/vision/PLATFORM_IDENTITY.md) |
| 데이터 흐름과 개발 구조 확인 | [기술 설계 위키](docs/README.md) · [프로젝트 구성](docs/architecture/README.md#wiki-layout) |
| Windows, Ubuntu, macOS와 S3 기능별 검증 목표 확인 | [호환성](docs/compatibility/README.md) |
| 주요 결정의 근거 확인 | [아키텍처 결정 기록](docs/adr/README.md) |
| 개발 참여 | [개발 시작하기](docs/development/README.md#wiki-start) · [에이전트 협업 지침](AGENTS.md) |
| 사용자에게 영향을 주는 변경 확인 | [변경 이력](CHANGELOG.md) |

## 라이선스

[Apache License 2.0](LICENSE)
