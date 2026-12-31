"""전용 RustFS 버킷의 초기화와 읽기 전용 S3 계약 검증."""

import os
import subprocess
import time
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from subprocess import Popen
from tempfile import TemporaryDirectory

import boto3
from botocore.client import BaseClient
from botocore.config import Config
from botocore.exceptions import ClientError, ConnectionError, HTTPClientError
from botocore.session import Session

BUCKET = "workspace-dev"
SAMPLES = {
    "files/문서/보고서 + 1.txt": b"first\n",
    "files/Report.csv": b"id\n1\n",
    "files/report.csv": b"id\n2\n",
    "private/hidden.txt": b"private\n",
}
POLICY = Path(__file__).with_name("reader-policy.json")


@dataclass(frozen=True, repr=False)
class Credentials:
    access: str
    secret: str

    def __post_init__(self) -> None:
        if not self.access or not self.secret:
            raise RuntimeError("빈 로컬 자격 증명")


def client(port: int, keys: Credentials) -> BaseClient:
    """환경의 기본 AWS 계정과 프록시를 사용하지 않는 로컬 전용 클라이언트."""
    session = Session()
    config = session.get_component("config_store")
    config.set_config_variable("profile", None)
    config.set_config_variable("config_file", os.devnull)
    config.set_config_variable("credentials_file", os.devnull)
    return boto3.Session(botocore_session=session).client(
        "s3",
        endpoint_url=f"http://127.0.0.1:{port}",
        region_name="us-east-1",
        aws_access_key_id=keys.access,
        aws_secret_access_key=keys.secret,
        config=Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            proxies={},
            retries={"total_max_attempts": 1},
            connect_timeout=2,
            read_timeout=5,
        ),
    )


def wait_ready(port: int, admin: Credentials, process: Popen | None = None) -> None:
    """익명 상태 확인 대신 인증된 목록 조회까지 대기한다."""
    deadline = time.monotonic() + 60
    with closing(client(port, admin)) as s3:
        while time.monotonic() < deadline:
            if process is not None and process.poll() is not None:
                raise RuntimeError("준비 확인 전에 RustFS 프로세스 종료")
            try:
                s3.list_buckets()
                return
            except ClientError as error:
                if error.response["ResponseMetadata"]["HTTPStatusCode"] < 500:
                    raise
            except (ConnectionError, HTTPClientError):
                pass
            time.sleep(0.3)
    raise RuntimeError("RustFS 준비 시간 초과")


def bootstrap(port: int, admin: Credentials, reader: Credentials) -> None:
    """전용 볼륨 최초 설정. 중단 후 재시도해도 기존 객체를 교체하지 않는다."""
    with closing(client(port, admin)) as s3:
        names = {b["Name"] for b in s3.list_buckets()["Buckets"]}
        if names - {BUCKET}:
            raise RuntimeError("다른 버킷이 존재하는 저장소에는 초기화할 수 없음")
        if not names:
            s3.create_bucket(Bucket=BUCKET)
        for key, body in SAMPLES.items():
            try:
                s3.put_object(Bucket=BUCKET, Key=key, Body=body, IfNoneMatch="*")
            except ClientError as error:
                if error.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
                    raise

    configure_reader(port, admin, reader, POLICY, "workspace-reader")


def configure_reader(
    port: int, admin: Credentials, reader: Credentials, policy: Path, name: str
) -> None:
    """시험 전용 사용자에게 지정한 읽기 정책을 연결한다."""
    # rc의 기본 별칭과 사용자 설정을 격리하고 비밀 키는 인자에 넣지 않는다.
    with TemporaryDirectory() as home:
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT") if k in os.environ}
        env.update(
            HOME=home,
            USERPROFILE=home,
            APPDATA=home,
            RC_HOST_dev=f"http://{admin.access}:{admin.secret}@127.0.0.1:{port}",
            READER_SECRET=reader.secret,
        )
        for args in (
            ["user", "add", "dev", reader.access, "--secret-from-env", "READER_SECRET"],
            ["policy", "create", "dev", name, str(policy.resolve())],
            ["policy", "attach", "dev", name, "--user", reader.access],
        ):
            result = subprocess.run(
                ["rc", "admin", *args],
                cwd=home,
                env=env,
                check=False,
                capture_output=True,
                timeout=30,
            )
            if result.returncode:
                raise RuntimeError(f"rc admin {args[0]} {args[1]} 실패")


def verify_read(port: int, reader: Credentials, *, test: bool = False) -> None:
    """시험에서는 한 건씩 순회하고 개발 볼륨에서는 첫 페이지만 조회한다."""
    with closing(client(port, reader)) as s3:
        expected = {key for key in SAMPLES if key.startswith("files/")}
        pages = s3.get_paginator("list_objects_v2").paginate(
            Bucket=BUCKET,
            Prefix="files/",
            PaginationConfig={"PageSize": 1 if test else 100},
        )
        keys = []
        for page in pages:
            keys.extend(obj["Key"] for obj in page.get("Contents", []))
            if not test:
                break
        if any(not key.startswith("files/") for key in keys):
            raise RuntimeError("허용된 접두사의 객체 목록 불일치")
        if not test:
            if keys:
                with s3.get_object(Bucket=BUCKET, Key=keys[0])["Body"] as body:
                    body.read(1)
            return
        if keys != sorted(expected):
            raise RuntimeError("페이지 순회 결과 불일치")
        folder = s3.list_objects_v2(Bucket=BUCKET, Prefix="files/", Delimiter="/")
        if folder.get("CommonPrefixes") != [{"Prefix": "files/문서/"}]:
            raise RuntimeError("하위 폴더 불일치")
        if s3.list_objects_v2(Bucket=BUCKET, Prefix="files/empty/")["KeyCount"] != 0:
            raise RuntimeError("빈 폴더 조회 실패")
        for key in expected:
            with s3.get_object(Bucket=BUCKET, Key=key)["Body"] as body:
                if body.read(len(SAMPLES[key]) + 1) != SAMPLES[key]:
                    raise RuntimeError("예제 객체 내용 불일치")


def verify_denials(port: int, reader: Credentials) -> None:
    """격리된 시험 볼륨에서만 쓰기와 삭제 거부를 검증한다."""
    with closing(client(port, reader)) as s3:
        target = {"Bucket": BUCKET, "Key": "files/Report.csv"}
        for operation, params in (
            (s3.list_buckets, {}),
            (s3.list_objects_v2, {"Bucket": BUCKET}),
            (s3.list_objects_v2, {"Bucket": BUCKET, "Prefix": "private/"}),
            (s3.get_object, {"Bucket": BUCKET, "Key": "private/hidden.txt"}),
            (s3.put_object, {**target, "Body": b"changed"}),
            (s3.delete_object, target),
        ):
            try:
                operation(**params)
            except ClientError as error:
                if (
                    error.response["Error"]["Code"] == "AccessDenied"
                    and error.response["ResponseMetadata"]["HTTPStatusCode"] == 403
                ):
                    continue
                raise
            raise RuntimeError(f"읽기 권한 범위 초과: {operation.__name__}")
