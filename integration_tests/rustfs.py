"""로컬 개발 저장소 실행과 독립 볼륨에서의 재시작 시험."""

import argparse
import json
import os
import secrets
import socket
import subprocess
from collections.abc import Iterator
from configparser import ConfigParser
from configparser import Error as ConfigError
from contextlib import contextmanager, nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory, mkstemp

from botocore.exceptions import BotoCoreError, ClientError
from filelock import FileLock, Timeout

from storage import Credentials, bootstrap, verify_denials, verify_read, wait_ready

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / ".local"


def check_version(binary: str, version: str) -> None:
    result = subprocess.run(
        [binary, "--version"], capture_output=True, text=True, check=True, timeout=10
    )
    if result.stdout.splitlines()[:1] != [f"{binary} {version}"]:
        raise RuntimeError(f"{binary} {version} 필요")


def new_keys() -> Credentials:
    return Credentials(secrets.token_hex(10), secrets.token_hex(20))


def compose(project: str, port: int, admin: Credentials, *args: str) -> None:
    env = dict(
        os.environ,
        RUSTFS_ACCESS_KEY=admin.access,
        RUSTFS_SECRET_KEY=admin.secret,
        WORKSPACE_PORT=str(port),
    )
    subprocess.run(
        ["docker", "compose", "-f", str(ROOT / "compose.yaml"), "-p", project, *args],
        env=env,
        check=True,
    )


def _write_secret(path: Path, contents: str) -> None:
    """초기화 잠금 안에서만 호출한다. 쓰기가 끝난 파일만 최종 경로에 공개한다."""
    fd, name = mkstemp(dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write(contents)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def prepare(local: Path) -> None:
    """초기화 도중 중단된 경우 이전 프로젝트와 계정을 그대로 사용한다."""
    if (local / "ready").exists():
        raise RuntimeError("초기화된 볼륨은 up으로 시작")
    check_version("rc", "0.1.40")
    local.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not (local / "admin.json").exists():
        if any(local.iterdir()):
            raise RuntimeError("기존 저장소의 관리자 설정 복구 필요")
        admin = new_keys()
        _write_secret(
            local / "admin.json",
            json.dumps(
                {
                    "project": f"s3w-dev-{secrets.token_hex(6)}",
                    "access": admin.access,
                    "secret": admin.secret,
                }
            ),
        )
    if not (local / "credentials").exists():
        reader = new_keys()
        _write_secret(
            local / "credentials",
            f"[workspace-reader]\naws_access_key_id = {reader.access}\n"
            f"aws_secret_access_key = {reader.secret}\n",
        )


def development(command: str, port: int, native: bool) -> None:
    """초기화 시에만 예제와 정책을 설정한다. 재기동 시 기존 객체를 읽어 확인한다."""
    local = LOCAL / ("rustfs-native" if native else "rustfs")
    if LOCAL.is_symlink():
        raise RuntimeError("로컬 설정 경로에 심볼릭 링크 사용 불가")
    LOCAL.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        with FileLock(local.with_suffix(".lock"), timeout=0):
            _run_local(local, command, port, native)
    except Timeout:
        raise RuntimeError("같은 저장소를 사용하는 프로세스가 이미 실행 중") from None


def _run_local(local: Path, command: str, port: int, native: bool) -> None:
    for path in (local, local / "admin.json", local / "credentials"):
        if path.is_symlink():
            raise RuntimeError("로컬 설정 경로에 심볼릭 링크 사용 불가")
        if os.name == "posix" and path.exists():
            path.chmod(0o700 if path == local else 0o600)
    if native:
        check_version("rustfs", "1.1.0")
        if (
            command == "up"
            and (local / "ready").exists()
            and not (local / "data").is_dir()
        ):
            raise RuntimeError("기존 데이터 디렉터리 복구 필요")
    if command == "init":
        prepare(local)
    elif command == "up" and not (local / "ready").exists():
        raise RuntimeError("init으로 초기화 필요")

    config = json.loads((local / "admin.json").read_text(encoding="utf-8"))
    admin = Credentials(config["access"], config["secret"])
    if command == "stop":
        compose(config["project"], port, admin, "stop")
        return
    profiles = ConfigParser(interpolation=None)
    profiles.read(local / "credentials", encoding="utf-8")
    profile = profiles["workspace-reader"]
    reader = Credentials(profile["aws_access_key_id"], profile["aws_secret_access_key"])
    if reader.access == admin.access:
        raise RuntimeError("관리자 키를 읽기 계정으로 사용할 수 없음")
    if not native:
        compose(config["project"], port, admin, "up", "-d")
    with native_server(local, port, admin) if native else nullcontext() as process:
        wait_ready(port, admin, process)
        if command == "init":
            bootstrap(port, admin, reader)
        verify_read(port, reader)
        if command == "init":
            (local / "ready").touch()
        print(
            f"읽기 확인 완료  http://127.0.0.1:{port}  s3://workspace-dev/files/",
            flush=True,
        )
        if process is not None:
            raise SystemExit(process.wait())


@contextmanager
def native_server(
    home: Path, port: int, admin: Credentials
) -> Iterator[subprocess.Popen]:
    # 이미 실행 중인 서버의 응답을 새 프로세스의 준비 신호로 오인하지 않는다.
    with socket.socket() as sock:
        if os.name == "posix":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", port))
        except OSError:
            raise RuntimeError(f"로컬 포트 {port} 사용 불가") from None
    data = home / "data"
    data.mkdir(exist_ok=True)
    env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT") if k in os.environ}
    env.update(
        HOME=str(home),
        RUSTFS_ACCESS_KEY=admin.access,
        RUSTFS_SECRET_KEY=admin.secret,
        RUSTFS_CONSOLE_ENABLE="false",
        RUSTFS_REGION="us-east-1",
    )
    with subprocess.Popen(
        ["rustfs", "server", "--address", f"127.0.0.1:{port}", str(data)],
        cwd=home,
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as process:
        try:
            yield process
        finally:
            process.terminate()
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                process.kill()
                raise


@contextmanager
def compose_server(project: str, port: int, admin: Credentials) -> Iterator[None]:
    compose(project, port, admin, "up", "-d")
    try:
        yield
    finally:
        compose(project, port, admin, "stop")


def test_restart(native: bool, api: bool = False) -> None:
    """임의 시험 프로젝트만 정리하고 개발 볼륨과 계정은 사용하지 않는다."""
    check_version("rc", "0.1.40")
    if native:
        check_version("rustfs", "1.1.0")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    admin, reader = new_keys(), new_keys()
    project = f"s3w-test-{secrets.token_hex(8)}"
    with TemporaryDirectory() as home:
        try:
            for first in (True, False):
                server = (
                    native_server(Path(home), port, admin)
                    if native
                    else compose_server(project, port, admin)
                )
                with server as process:
                    wait_ready(port, admin, process)
                    if first:
                        bootstrap(port, admin, reader)
                    verify_denials(port, reader)
                    verify_read(port, reader, test=True)
                    print("초기 검증 통과" if first else "재시작 검증 통과")
                    if api and not first:
                        from check_api import verify_api

                        verify_api(port, admin, reader)
        finally:
            if not native:
                compose(project, port, admin, "down", "--volumes")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("init", "up", "stop"):
        cmd = commands.add_parser(name)
        cmd.add_argument("--port", type=int, default=9000)
        if name != "stop":
            cmd.add_argument("--native", action="store_true")
    test = commands.add_parser("test")
    test.add_argument("--native", action="store_true")
    test.add_argument("--api", action="store_true")
    args = parser.parse_args()
    if args.command == "test":
        test_restart(args.native, args.api)
    elif 1 <= args.port <= 65535:
        development(args.command, args.port, getattr(args, "native", False))
    else:
        parser.error("포트 범위 1–65535")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except (KeyError, ConfigError, json.JSONDecodeError):
        raise SystemExit("로컬 계정 설정 파일 형식 오류") from None
    except ClientError as error:
        raise SystemExit(
            f"{error.operation_name} 실패 ({error.response['Error']['Code']})"
        ) from None
    except (OSError, subprocess.SubprocessError, BotoCoreError) as error:
        raise SystemExit(
            f"실행 환경 오류 ({type(error).__name__}) {getattr(error, 'filename', '')}"
        ) from None
    except RuntimeError as error:
        raise SystemExit(str(error)) from None
