# 기술 설계 위키

S3 Workspace의 설계 원칙과 구성 요소별 책임을 정의한다. 각 주제의 동작 기준은 해당 문서에서 관리하고, 주요 결정의 배경과 대안은 아키텍처 결정 기록에 남긴다.

## 목차

- [1. 프로젝트 정체성](vision/PLATFORM_IDENTITY.md)
  - [1.1 설계 배경](vision/PLATFORM_IDENTITY.md#wiki-background)
  - [1.2 핵심 목표](vision/PLATFORM_IDENTITY.md#wiki-objectives)
  - [1.3 설계 원칙](vision/PLATFORM_IDENTITY.md#wiki-principles)
    - [1.3.1 읽기 전용 접근](vision/PLATFORM_IDENTITY.md#wiki-read-only)
    - [1.3.2 기능 확장](vision/PLATFORM_IDENTITY.md#wiki-extensibility)
- [2. 저장과 접근 구조](architecture/README.md)
  - [2.1 웹과 S3 클라이언트의 접근 경로](architecture/README.md#wiki-access)
  - [2.2 객체 식별과 버전 참조](architecture/README.md#wiki-objects)
  - [2.3 파일 작업과 예외 처리](architecture/README.md#wiki-crud)
  - [2.4 프로젝트 구성](architecture/README.md#wiki-layout)
- [3. 호환성 및 실행 환경](compatibility/README.md)
  - [3.1 운영체제와 CPU 아키텍처](compatibility/README.md#wiki-platforms)
  - [3.2 파일 입출력](compatibility/README.md#wiki-files)
  - [3.3 S3 기능별 호환성](compatibility/README.md#wiki-s3)
- [4. 배포와 복구](deployment/README.md)
  - [4.1 배포 검증](deployment/README.md#wiki-deployment)
  - [4.2 복원 리허설](deployment/README.md#wiki-recovery)
- [5. 권한과 공유](security/README.md)
  - [5.1 접근 경로별 권한](security/README.md#wiki-permissions)
  - [5.2 권한 검증](security/README.md#wiki-authorization-tests)
- [6. 개발 및 검증 기준](development/README.md)
  - [6.1 개발 시작하기](development/README.md#wiki-start)
  - [6.2 변경 범위별 검증](development/README.md#wiki-testing)
  - [6.3 출시 판단](development/README.md#wiki-release)
- [7. 아키텍처 결정 기록](adr/README.md)
  - [ADR-0001 · 원본 객체 키와 로컬 경로의 분리](adr/0001-object-keys-and-local-paths.md)

[프로젝트 홈](../README.md) · [에이전트 협업 지침](../AGENTS.md)
