"""독립 시험 볼륨에서 실제 Go 서버의 응답을 OpenAPI 및 Boto3와 대조한다."""

import json
import os
import secrets
import subprocess
import sys
from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

import yaml
from botocore.client import BaseClient
from jsonschema import Draft202012Validator, FormatChecker
from openapi_spec_validator import validate

from check_transfers import verify_transfers
from storage import BUCKET, Credentials, client, configure_reader

ROOT = Path(__file__).resolve().parents[1]
VERSIONS = "workspace-versions"
LIST = "entries/list"
STAT = "objects/stat"


def _fixture(
    home: Path, port: int, admin: Credentials, reader: Credentials, root: BaseClient
) -> list[str]:
    for suffix in (
        "A",
        "a",
        "a/file",
        "a/child/leaf",
        "b/",
        "sample + 100%.txt",
        "%2F.txt",
        "한글",
        "한글",
        "😀.bin",
        "c/v=1/part.parquet",
    ):
        root.put_object(
            Bucket=BUCKET,
            Key="files/" + suffix,
            Body=b"" if suffix == "b/" else suffix.encode(),
        )

    # 개발 계정의 권한을 넓히지 않고 별도 버킷과 사용자로 고정 버전을 확인한다.
    version_reader = Credentials(secrets.token_hex(10), secrets.token_hex(20))
    root.create_bucket(Bucket=VERSIONS)
    root.put_bucket_versioning(
        Bucket=VERSIONS, VersioningConfiguration={"Status": "Enabled"}
    )
    versions = [
        root.put_object(Bucket=VERSIONS, Key="data", Body=body)["VersionId"]
        for body in (b"v1", b"new version")
    ]
    policy = home / "versions.json"
    policy.write_text(
        json.dumps(
            {
                "Version": "2012-10-17",
                "Statement": [
                    {
                        "Effect": "Allow",
                        "Action": ["s3:GetObject", "s3:GetObjectVersion"],
                        "Resource": [f"arn:aws:s3:::{VERSIONS}/*"],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    configure_reader(port, admin, version_reader, policy, "workspace-versions")
    with (home / "credentials").open("x", encoding="utf-8") as f:
        for name, keys in (("reader", reader), ("history", version_reader)):
            f.write(
                f"[{name}]\naws_access_key_id = {keys.access}\naws_secret_access_key = {keys.secret}\n"
            )

    local = {
        "id": "local",
        "name": "Local",
        "bucket": BUCKET,
        "rootPrefix": "files/",
        "endpoint": f"http://127.0.0.1:{port}",
        "profile": "reader",
        "credentialsFile": "credentials",
        "region": "us-east-1",
        "pathStyle": True,
    }
    history = dict(
        local,
        id="history",
        bucket=VERSIONS,
        rootPrefix="",
        profile="history",
        versions=True,
    )
    settings = {
        "workspaces": [local, history],
        "users": [
            {
                "id": "first",
                "tokenEnv": "TOKEN_A",
                "grants": {
                    "local": ["list", "stat", "version"],
                    "history": ["stat", "version"],
                },
            },
            {"id": "second", "tokenEnv": "TOKEN_B", "grants": {"local": ["list"]}},
        ],
    }
    (home / "config.json").write_text(json.dumps(settings), encoding="utf-8")
    return versions


def _exercise(
    endpoint: str,
    token: str,
    other: str,
    read: BaseClient,
    versions: list[str],
    root: BaseClient,
) -> None:
    spec = yaml.safe_load((ROOT / "api/openapi.yaml").read_text(encoding="utf-8"))
    validate(spec)
    http = build_opener(ProxyHandler({}))

    def call(action="", body=None, *, user=token, workspace="local", expected=200):
        route = "/v1/workspaces"
        if action:
            route += "/{workspaceId}/" + action
        request = Request(
            endpoint + route.replace("{workspaceId}", workspace),
            headers={
                "Authorization": "Bearer " + user,
                "Content-Type": "application/json",
            },
            data=json.dumps(body).encode() if action else None,
        )
        try:
            response = http.open(request, timeout=20)
        except HTTPError as error:
            response = error
        with response:
            raw = response.read()
            assert response.status == expected, (action, expected, response.status)
            assert response.headers["Cache-Control"] == "no-store"
            assert token.encode() not in raw and other.encode() not in raw
            value = json.loads(raw)
        responses = spec["paths"][route][request.get_method().lower()]["responses"]
        definition = responses[str(expected)]
        if "$ref" in definition:
            definition = spec["components"]["responses"][
                definition["$ref"].split("/")[-1]
            ]
        schema = definition["content"]["application/json"]["schema"]
        Draft202012Validator(
            dict(schema, components=spec["components"]), format_checker=FormatChecker()
        ).validate(value)
        return value

    assert call(user="missing", expected=401)["code"] == "UNAUTHENTICATED"
    assert [w["id"] for w in call(user=other)["workspaces"]] == ["local"]
    assert (
        call(STAT, {"key": "data"}, user=other, workspace="history", expected=404)[
            "code"
        ]
        == "NOT_FOUND"
    )
    assert (
        call(STAT, {"key": "files/a"}, user=other, expected=403)["code"]
        == "ACCESS_DENIED"
    )
    for prefix in ("", "files-other/", "private/"):
        assert call(LIST, {"prefix": prefix}, expected=403)["code"] == "ACCESS_DENIED"
    assert call(LIST, {"prefix": "files/empty/"})["entries"] == []
    assert call(LIST, {"limit": 0}, expected=400)["code"] == "INVALID_REQUEST"
    first = call(LIST, {"limit": 1})
    req = {"limit": 1, "cursor": first["nextCursor"]}
    assert call(LIST, req, user=other, expected=409)["code"] == "CURSOR_INVALID"
    assert call(LIST, dict(req, limit=2), expected=409)["code"] == "CURSOR_INVALID"
    assert call(LIST, req)["entries"] == call(LIST, req)["entries"]

    for prefix in ("files/", "files/문서/", "files/b/", "files/a/"):
        reference = read.list_objects_v2(Bucket=BUCKET, Prefix=prefix, Delimiter="/")
        expected = [
            ("folder", obj["Prefix"], None)
            for obj in reference.get("CommonPrefixes", [])
        ]
        for obj in reference.get("Contents", []):
            expected.append(("object", obj["Key"], obj["Size"]))
            stat = call(STAT, {"key": obj["Key"]})
            assert (stat["key"], stat["size"], stat["etag"]) == (
                obj["Key"],
                obj["Size"],
                obj["ETag"],
            )
        for limit in (1, 2, 3, 5):
            req = {"prefix": prefix, "limit": limit}
            found = []
            for _ in range(len(expected) + 1):
                result = call(LIST, req)
                assert result["prefix"] == prefix
                found.extend(
                    (e["kind"], e.get("key", e.get("prefix")), e.get("size"))
                    for e in result["entries"]
                )
                if "nextCursor" not in result:
                    break
                req["cursor"] = result["nextCursor"]
            else:
                raise AssertionError("페이지 순회 미종료")
            assert sorted(found) == sorted(expected)
    assert (
        call(STAT, {"key": "files/a", "versionId": "v1"}, expected=409)["code"]
        == "VERSION_UNSUPPORTED"
    )
    old = call(STAT, {"key": "data", "versionId": versions[0]}, workspace="history")
    latest = call(STAT, {"key": "data"}, workspace="history")
    assert (old["versionId"], old["size"]) == (versions[0], 2)
    assert (latest["versionId"], latest["size"]) == (versions[1], 11)
    root.delete_object(Bucket=VERSIONS, Key="data", VersionId=versions[0])
    gone = call(
        STAT,
        {"key": "data", "versionId": versions[0]},
        workspace="history",
        expected=404,
    )
    assert gone["code"] == "NOT_FOUND"
    assert call(STAT, {"key": "data"}, workspace="history")["versionId"] == versions[1]


def verify_api(port: int, admin: Credentials, reader: Credentials) -> None:
    """API 프로세스와 임시 자격 증명을 시험 종료 시 정리한다."""
    if sys.flags.optimize:
        raise RuntimeError("최적화 모드에서 API 시험 실행 불가")
    with (
        TemporaryDirectory() as folder,
        closing(client(port, admin)) as root,
        closing(client(port, reader)) as read,
    ):
        home = Path(folder)
        binary = home / "workspace-api.exe"
        subprocess.run(
            ["go", "build", "-mod=readonly", "-o", str(binary), "."],
            cwd=ROOT / "server",
            check=True,
        )
        versions = _fixture(home, port, admin, reader, root)
        token, other = secrets.token_hex(32), secrets.token_hex(32)
        def start():
            return _server(binary, home, token, other)

        with start() as endpoint:
            _exercise(endpoint, token, other, read, versions, root)
        print("OpenAPI, Boto3 목록·상세, 고정 버전 및 권한 검증 통과")
        verify_transfers(home, binary, start, port, admin, token, other, root)


@contextmanager
def _server(binary: Path, home: Path, token: str, other: str):
    with subprocess.Popen(
        [binary, "-config", "config.json", "-port", "0"],
        cwd=home,
        env=dict(os.environ, TOKEN_A=token, TOKEN_B=other),
        stdout=subprocess.PIPE,
        text=True,
    ) as process:
        try:
            endpoint = process.stdout.readline().strip()
            if not endpoint.startswith("http://127.0.0.1:"):
                raise RuntimeError("API 기동 실패")
            yield endpoint
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
