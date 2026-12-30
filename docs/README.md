# 기술 설계 위키

각 질문의 기준은 아래 연결된 문서 한 곳에서 관리한다. 현재 문서는 설계 목표를 설명한다. 구현과 지원 여부는 검증한 뒤 릴리스별로 표시한다.

| 질문 | 설계 기준 |
| --- | --- |
| 어떤 사용자의 어떤 문제를 해결하는가? | [1. 제품 정체성](vision/PLATFORM_IDENTITY.md) |
| 첫 기능의 완료 조건은 무엇인가? | [1.1 읽기 전용 탐색](vision/PLATFORM_IDENTITY.md#wiki-first-slice) |
| 웹과 S3 도구의 접근 경로는 어떻게 다른가? | [2. 저장과 접근 구조](architecture/README.md#wiki-access) |
| 객체와 데이터셋 버전을 어떻게 식별하는가? | [2.1 고정 참조](architecture/README.md#wiki-objects) |
| 쓰기 충돌과 취소는 어떻게 처리하는가? | [2.2 파일 변경](architecture/README.md#wiki-crud) |
| 구현 코드는 어디에 두는가? | [2.3 프로젝트 구성](architecture/README.md#wiki-layout) |
| 어떤 환경에서 어느 기능을 보장하는가? | [3. 호환성 및 실행 환경](compatibility/README.md#wiki-platforms) |
| 한글과 파일명 충돌은 어떻게 처리하는가? | [3.1 파일 입출력](compatibility/README.md#wiki-files) |
| 엔진별 지원 기능을 어떻게 구분하는가? | [3.2 S3 호환성](compatibility/README.md#wiki-s3) |
| 서버 배포와 복구를 어떻게 검증하는가? | [4. 배포와 복구](deployment/README.md) |
| 웹과 외부 클라이언트 권한은 어디에서 판정하는가? | [5. 권한과 공유](security/README.md) |
| 어떤 변경에 어떤 검사가 필요한가? | [6. 개발 및 검증](development/README.md) |
| 왜 이 구조를 선택했는가? | [7. 아키텍처 결정 기록](adr/README.md) |

사용자가 보는 동작과 예외는 주제별 문서에 둔다. 구현 필드와 기본값은 코드 및 자동 생성 명세에서 확인한다. 절 제목이 바뀌어도 참조 중인 명시적 앵커는 유지한다.

## 설계 체계 참고 자료

- [MCP Server Platform](https://github.com/so9093-K/mcp-server-platform/tree/main/docs)의 설계 위키와 결정 기록
- [SOS Machine Learning Platform](https://github.com/so9093-K/sos-machine-learning-platform/blob/main/AGENTS.md)의 협업 지침과 검증 책임

[프로젝트 홈](../README.md) · [작업 지침](../AGENTS.md)
