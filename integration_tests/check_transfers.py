"""별도 쓰기 계정으로 전송 제어와 서명된 본문 요청을 분리해 검증한다."""

import base64
import hashlib
import json
import secrets
import subprocess
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

import yaml
from jsonschema import Draft202012Validator, FormatChecker

from storage import BUCKET, Credentials, configure_reader


def digest(data: bytes) -> str:
    return base64.b64encode(hashlib.sha256(data).digest()).decode()


def configure(home: Path, binary: Path, port: int, admin: Credentials) -> None:
    writer = Credentials(secrets.token_hex(10), secrets.token_hex(20))
    policy = home / "writer.json"
    rule = {
        "Effect": "Allow",
        "Resource": [f"arn:aws:s3:::{BUCKET}/files/*"],
        "Action": [
            "s3:PutObject", "s3:GetObject",
            "s3:ListMultipartUploadParts", "s3:AbortMultipartUpload",
        ],
    }
    policy.write_text(json.dumps({"Version": "2012-10-17", "Statement": [rule]}))
    configure_reader(port, admin, writer, policy, "transfer-writer")
    with (home / "credentials").open("a", encoding="utf-8") as f:
        f.write(f"[writer]\naws_access_key_id = {writer.access}\naws_secret_access_key = {writer.secret}\n")
    path = home / "config.json"
    config = json.loads(path.read_text())
    config["transferDB"] = "sessions.sqlite"
    config["workspaces"][0]["transfers"] = {
        "generation": "g1", "writerProfile": "writer",
        "create": True, "replace": True, "download": True,
    }
    config["users"][0]["grants"]["local"].extend(["create", "replace", "download"])
    config["users"][1]["grants"]["local"].append("create")
    path.write_text(json.dumps(config))
    subprocess.run([binary, "-init-transfer-db", home / "sessions.sqlite"], check=True)


def verify_transfers(home, binary, start, port, admin, token, other, root) -> None:
    configure(home, binary, port, admin)
    spec = yaml.safe_load((Path(__file__).resolve().parents[1] / "api/openapi.yaml").read_text(encoding="utf-8"))
    http = build_opener(ProxyHandler({}))

    def call(path, body=None, *, user=token, expected=200):
        request = Request(
            endpoint + "/v1/workspaces/local/transfers/" + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Authorization": "Bearer " + user, "Content-Type": "application/json"},
        )
        try:
            response = http.open(request, timeout=25)
        except HTTPError as error:
            response = error
        with response:
            result = json.load(response)
            assert response.status == expected, (path, response.status, result.get("code"))
            assert response.headers["Cache-Control"] == "no-store"
            segments = path.split("/")
            if len(segments[0]) == 36:
                segments[0] = "{id}"
            if segments[-1] in ("pause", "resume", "complete", "cancel"):
                segments[-1] = "{action}"
            route = "/v1/workspaces/{workspaceId}/transfers/" + "/".join(segments)
            contract = spec["paths"][route][request.get_method().lower()]
            if expected < 400:
                schema = contract["responses"][str(expected)]["content"]["application/json"]["schema"]
            else:
                schema = spec["components"]["schemas"]["Error"]
            # 검증 실패에도 서명 URL과 응답 본문은 출력하지 않는다.
            validator = Draft202012Validator(dict(schema, components=spec["components"]), format_checker=FormatChecker())
            assert validator.is_valid(result), (path, "응답 명세 불일치")
            if body is not None and expected < 400:
                schema = contract["requestBody"]["content"]["application/json"]["schema"]
                assert Draft202012Validator(dict(schema, components=spec["components"])).is_valid(body), path
            return result

    def direct(ticket, data=None):
        method = "GET" if data is None else "PUT"
        assert ticket["method"] == method
        assert ticket["url"].startswith(f"http://127.0.0.1:{port}/")
        headers = ticket["headers"]
        assert {k.lower() for k in headers} == (
            {"range", "if-match"} if data is None else {"x-amz-checksum-sha256"}
        )
        request = Request(ticket["url"], data=data, headers=headers, method=method)
        try:
            with http.open(request, timeout=30) as response:
                assert response.status == (206 if data is None else 200)
                return response.headers["ETag"], response.read()
        except Exception as error:
            raise AssertionError(("구간 전송 실패", getattr(error, "code", None))) from None

    def upload(sid, number, data):
        part = dict(number=number, checksum=digest(data))
        ticket = call(sid + "/sign", part)
        etag, _ = direct(ticket, data)
        receipt = dict(part, etag=etag, size=len(data))
        first = call(sid + "/parts/confirm", receipt)
        assert call(sid + "/parts/confirm", receipt) == first
        if first["size"] > first["partSize"]:
            call(sid + "/sign", dict(part, checksum=digest(b"x")), expected=409)
        return first

    key = "files/전송 + %2F.bin"
    with start() as endpoint:
        caps = call("capabilities")
        assert caps["download"] and caps["create"] and caps["replace"]
        assert not call("capabilities", user=other)["replace"]
        data = b"z" * caps["partSize"] + b"tail"
        request = dict(requestId="r1", operation="create", key=key, size=len(data), sha256=digest(data))
        call("create", dict(request, key="outside"), expected=403)
        session = call("create", request)
        sid = session["id"]
        assert call("create", request) == session
        call("create", dict(request, key=key + "2"), expected=409)
        call(sid, user=other, expected=404)
        assert call("list", {}, user=other)["sessions"] == []
        rev = dict(revision=session["revision"])
        call(sid + "/complete", rev, expected=409)
        assert upload(sid, 1, data[:-4])["confirmedBytes"] == len(data) - 4
        paused = call(sid + "/pause", rev)
        call(sid + "/resume", rev, expected=409)
        call(sid + "/sign", {"number": 2, "checksum": digest(data[-4:])}, expected=409)

    with start() as endpoint:
        assert call(sid) == paused
        resumed = call(sid + "/resume", dict(revision=paused["revision"]))
        assert resumed["confirmedBytes"] == len(data) - 4
        assert len(call(sid + "/parts/list", {})["parts"]) == 1
        upload(sid, 2, data[-4:])
        rev = dict(revision=resumed["revision"])
        done = call(sid + "/complete", rev)
        assert done["state"] == "completed" and call(sid + "/complete", rev) == done
        download = dict(requestId="d", operation="download", key=key, etag=done["etag"])
        call("create", download, user=other, expected=403)
        read = call("create", download)
        for n, chunk in enumerate((data[:-4], data[-4:]), 1):
            ticket = call(read["id"] + "/sign", dict(number=n))
            assert direct(ticket) == (done["etag"], chunk)
            call(read["id"] + "/parts/confirm", dict(number=n, size=len(chunk), checksum=digest(chunk)))
        assert call(read["id"] + "/complete", dict(revision=read["revision"]))["state"] == "completed"

        replace = dict(request, requestId="replace", operation="replace",
                       etag=done["etag"], size=3, sha256=digest(b"new"))
        stale = call("create", replace)
        upload(stale["id"], 1, b"new")
        root.put_object(Bucket=BUCKET, Key=key, Body=b"external")
        for v in (stale, call("create", dict(request, requestId="empty", size=0, sha256=digest(b"")))):
            call(v["id"] + "/complete", dict(revision=v["revision"]), expected=412)
            conflict = call(v["id"])
            assert conflict["state"] == "conflict"
            assert call(v["id"] + "/cancel", dict(revision=conflict["revision"]))["state"] == "cancelled"
        assert root.get_object(Bucket=BUCKET, Key=key)["Body"].read() == b"external"
        latest = root.head_object(Bucket=BUCKET, Key=key)["ETag"]
        fresh = call("create", dict(replace, requestId="fresh", etag=latest))
        upload(fresh["id"], 1, b"new")
        assert call(fresh["id"] + "/complete", dict(revision=fresh["revision"]))["state"] == "completed"
        assert root.get_object(Bucket=BUCKET, Key=key)["Body"].read() == b"new"
        empty = call("create", dict(request, key=key + ".empty", requestId="zero", size=0, sha256=digest(b"")))
        zero = call(empty["id"] + "/complete", dict(revision=empty["revision"]))
        assert zero["state"] == "completed"
        source = call("create", dict(download, requestId="read-zero", key=zero["key"], etag=zero["etag"]))
        paused = call(source["id"] + "/pause", dict(revision=source["revision"]))
        root.put_object(Bucket=BUCKET, Key=zero["key"], Body=b"changed")
        mismatch = call(source["id"] + "/resume", dict(revision=paused["revision"]), expected=412)
        assert mismatch["code"] == "OBJECT_CHANGED" and call(source["id"]) == paused
        assert call("list", {})["sessions"][0] == paused
    print("분할 전송, 세션 복구, 조건부 쓰기 및 충돌 후 정리 검증 통과")
