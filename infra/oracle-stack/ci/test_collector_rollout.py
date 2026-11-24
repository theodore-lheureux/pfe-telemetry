import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

DEPLOY = Path(__file__).resolve().parents[1] / "deploy"
sys.path.insert(0, str(DEPLOY))
rollout = __import__("rollout-collectors")

HOSTS = [("recount-collector-first", "i-00000000000000001"),
         ("recount-collector-second", "i-00000000000000002")]
VERSION = "recount-collector 0.1.0"
URL = "https://bucket.example/archive?signature=private"
AWS_ENV = {"AWS_ACCOUNT_ID": "123456789012", "AWS_ACCESS_KEY_ID": "test",
           "AWS_SECRET_ACCESS_KEY": "test", "AWS_SESSION_TOKEN": "test"}


def response(value, code=0, error=""):
    return subprocess.CompletedProcess([], code, json.dumps(value), error)


class RolloutTests(unittest.TestCase):
    def test_fleet_requires_both_expected_running_collectors(self):
        instances = [
            {"InstanceId": instance_id, "Architecture": "arm64", "State": {"Name": "running"},
             "Tags": [{"Key": "Name", "Value": name}]}
            for name, instance_id in reversed(HOSTS)
        ]
        with patch.object(rollout, "aws") as aws:
            for fleet in [instances[:1], [*instances, instances[0]], instances]:
                aws.return_value = response({"Reservations": [{"Instances": fleet}]})
                if len(fleet) == 2:
                    self.assertEqual(rollout.fleet(), HOSTS)
                else:
                    with self.assertRaises(rollout.RolloutError):
                        rollout.fleet()
            instances[1]["State"]["Name"] = "stopped"
            aws.return_value = response({"Reservations": [{"Instances": instances}]})
            with self.assertRaises(rollout.RolloutError):
                rollout.fleet()

    def test_archive_contains_only_the_regular_binary(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / "archive.tar.gz"
            binary = b"collector"
            with tarfile.open(archive, "w:gz") as bundle:
                item = tarfile.TarInfo("recount-collector")
                item.size = len(binary)
                bundle.addfile(item, io.BytesIO(binary))
            self.assertEqual(rollout.artifact_identity(archive)[1],
                             hashlib.sha256(binary).hexdigest())
            with tarfile.open(archive, "w:gz") as bundle:
                item.type = tarfile.SYMTYPE
                item.linkname = "/etc/shadow"
                bundle.addfile(item)
            with self.assertRaises(rollout.RolloutError):
                rollout.artifact_identity(archive)

    def test_ssm_waits_for_explicit_fresh_export_evidence(self):
        def aws_reply(status, stdout=""):
            return response({"Status": status, "StandardOutputContent": stdout, "ResponseCode": 0})

        with patch.object(rollout, "aws") as aws, patch.object(rollout.time, "sleep"):
            aws.side_effect = [
                response({"Command": {"CommandId": "command-id"}}),
                response(None, 1, "An error occurred (InvocationDoesNotExist)"),
                aws_reply("InProgress"),
                aws_reply("Success", f"{VERSION}: active; fresh export accepted\n"),
            ]
            rollout.run_on_host(*HOSTS[0], "upgrade", ["digest", VERSION, "archive_digest"], VERSION, URL)
            request = aws.call_args_list[0].kwargs["payload"]
            self.assertEqual(request["InstanceIds"], [HOSTS[0][1]])
            self.assertEqual(request["DocumentName"], "AWS-RunShellScript")
            self.assertNotIn(URL, request["Parameters"]["commands"][0].splitlines()[0])
            self.assertEqual(aws.call_count, 4)
            for result in (aws_reply("Success", "active"), aws_reply("TimedOut")):
                aws.side_effect = [response({"Command": {"CommandId": "command-id"}}), result]
                with self.assertRaises(rollout.RolloutError):
                    rollout.run_on_host(*HOSTS[0], "verify", ["digest", VERSION], VERSION)

    def test_first_failure_stops_the_rollout_and_deletes_the_archive(self):
        with (patch.dict(os.environ, AWS_ENV),
              patch.object(rollout, "aws") as aws,
              patch.object(rollout, "fleet", return_value=HOSTS),
              patch.object(rollout, "artifact_identity", return_value=("archive", "binary", VERSION)),
              patch.object(rollout, "run_on_host", side_effect=rollout.RolloutError("rejected")) as run):
            aws.side_effect = [response({"Account": "123456789012"}), response({}),
                               subprocess.CompletedProcess([], 0, URL, ""), response({})]
            with self.assertRaisesRegex(rollout.RolloutError, "rejected"):
                rollout.rollout("upgrade", Path("archive"))
            run.assert_called_once_with(*HOSTS[0], "upgrade", ["binary", VERSION, "archive"], VERSION, URL)
            put, delete = aws.call_args_list[1].args, aws.call_args_list[3].args
            self.assertEqual((put[1], delete[1]), ("put-object", "delete-object"))
            self.assertEqual(put[2:8], delete[2:8])

    def test_server_first_preflight_checks_every_host_without_installing(self):
        with (patch.dict(os.environ, AWS_ENV),
              patch.object(rollout, "aws", return_value=response({"Account": "123456789012"})) as aws,
              patch.object(rollout, "fleet", return_value=HOSTS),
              patch.object(rollout, "run_on_host") as run):
            rollout.rollout("check", None)
            aws.assert_called_once_with("sts", "get-caller-identity")
            self.assertEqual([call.args for call in run.call_args_list],
                             [(*host, "check") for host in HOSTS])


class HostTests(unittest.TestCase):
    def test_only_fresh_accepted_batches_count(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            binary = root / "recount-collector"
            binary.write_text(f"#!/bin/bash\nprintf '%s\\n' '{VERSION}'\n")
            binary.chmod(0o755)
            (root / "exe").symlink_to(binary)
            (root / "environ").write_bytes(b"OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.recount.cloud\0")
            fake_commands = """
uname() { echo aarch64; }
date() { echo 1760000000000000000; }
systemctl() {
    case "$*" in
        *MainPID*) echo 123 ;;
        *InvocationID*) echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
        is-active*) return 0 ;;
        *) return 1 ;;
    esac
}
journalctl() {
    [[ $* == *"_SYSTEMD_INVOCATION_ID=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa _PID=123" ]] || return 1
    printf '%s\\n' "$RECEIPT"
}
sleep() { :; }
"""
            script = (DEPLOY / "collector-host.sh").read_text().replace(
                "/usr/local/bin/recount-collector", str(binary),
            ).replace("/proc/$pid", str(root))
            for receipt, expected in [
                ("INFO Accepted collector batch created_ns=1759999999999999999", 1),
                ("WARN Batch permanently rejected", 1),
                ("INFO Accepted collector batch created_ns=1760000000000000001", 0),
            ]:
                with self.subTest(receipt=receipt):
                    result = subprocess.run(
                        ["bash", "-s", "--", "verify", hashlib.sha256(binary.read_bytes()).hexdigest(), VERSION],
                        input=fake_commands + script, env={**os.environ, "RECEIPT": receipt},
                        text=True, capture_output=True,
                    )
                    self.assertEqual(result.returncode, expected, result.stderr)
                    if expected:
                        self.assertIn("No fresh export was accepted", result.stderr)
