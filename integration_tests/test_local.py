"""사용자 설정과 개발 데이터를 건드리지 않는 실행 경계 검증."""

import os
import socket
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

import rustfs
import storage


class LocalTests(unittest.TestCase):
    def setUp(self) -> None:
        local = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.object(rustfs, "LOCAL", local))
        self.enterContext(patch.object(rustfs, "check_version"))
        self.home = local / "rustfs-native"

    def test_key_files_survive_retry(self) -> None:
        self.home.mkdir()
        rustfs.prepare(self.home)
        files = [self.home / name for name in ("admin.json", "credentials")]
        previous = [f.read_bytes() for f in files]
        rustfs.prepare(self.home)
        for path, value in zip(files, previous, strict=True):
            self.assertTrue(path.read_bytes() == value, "재시도 중 키 변경")
            if os.name == "posix":
                self.assertEqual(path.stat().st_mode & 0o077, 0)
        (self.home / "ready").touch()
        with self.assertRaisesRegex(RuntimeError, "초기화된 볼륨"):
            rustfs.prepare(self.home)

    def test_exclusive_native_start(self) -> None:
        def second_start(*args: object) -> None:
            with self.assertRaisesRegex(RuntimeError, "이미 실행 중"):
                rustfs.development("up", 19001, True)

        with patch.object(rustfs, "_run_local", side_effect=second_start) as run:
            rustfs.development("init", 19000, True)
            run.assert_called_once()

    def test_busy_port(self) -> None:
        with socket.socket() as occupied:
            occupied.bind(("127.0.0.1", 0))
            occupied.listen()
            port = occupied.getsockname()[1]
            with (
                self.assertRaisesRegex(RuntimeError, "포트"),
                rustfs.native_server(self.home, port, rustfs.new_keys()),
            ):
                self.fail("사용 중인 포트로 서버 실행")
            self.assertFalse(self.home.exists())

    def test_missing_volume(self) -> None:
        self.home.mkdir()
        (self.home / "ready").touch()
        with self.assertRaisesRegex(RuntimeError, "데이터 디렉터리 복구"):
            rustfs.development("up", 19000, True)
        self.assertFalse((self.home / "data").exists())

    def test_early_exit(self) -> None:
        process = Mock()
        process.poll.return_value = 1
        with self.assertRaisesRegex(RuntimeError, "프로세스 종료"):
            storage.wait_ready(19000, rustfs.new_keys(), process)

    def test_independent_aws_profile(self) -> None:
        with (
            patch.dict(os.environ, AWS_PROFILE="missing-local-profile"),
            closing(storage.client(19000, rustfs.new_keys())) as s3,
        ):
            self.assertEqual(s3.meta.endpoint_url, "http://127.0.0.1:19000")
