"""Upgrade or verify the AWS collector fleet from the attested workflow artifact."""

import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import tarfile
import tempfile
import time
import tomllib
import uuid
from pathlib import Path

REGION = "us-east-2"
HOST_SCRIPT = Path(__file__).with_name("collector-host.sh")
DOC = "AWS-RunShellScript"
EXPECTED_HOSTS = {"recount-collector-first", "recount-collector-second"}
EXECUTION_TIMEOUT = 480
DELIVERY_TIMEOUT = 60


class RolloutError(Exception):
    pass


def aws(service, operation, *arguments, payload=None):
    command = ["aws", "--region", REGION, "--output", "json", "--no-cli-pager",
               "--cli-connect-timeout", "10", "--cli-read-timeout", "15",
               service, operation, *arguments]
    if payload is None:
        return subprocess.run(command, capture_output=True, text=True, check=False)
    # The payload holds a signed URL, so it stays out of argv; the CLI reads a piped
    # file:///dev/stdin as empty. NamedTemporaryFile is created with mode 0600.
    with tempfile.NamedTemporaryFile("w", suffix=".json") as request:
        json.dump(payload, request)
        request.flush()
        return subprocess.run([*command, "--cli-input-json", f"file://{request.name}"],
                              capture_output=True, text=True, check=False)


def checked(result, operation):
    # AWS responses and SSM output can include instance IDs or signed URLs.
    if result.returncode:
        code = error_code(result)
        raise RolloutError(f"{operation} failed ({code or 'AWS CLI error'})")
    return result.stdout.strip()


def error_code(result):
    match = re.search(r"An error occurred \(([A-Za-z0-9_]+)\)", result.stderr)
    return match[1] if match else None


def fleet():
    inventory = json.loads(checked(aws(
        "ec2", "describe-instances", "--filters",
        "Name=tag:project,Values=recount", "Name=tag:component,Values=collectors",
        "Name=instance-state-name,Values=pending,running,stopping,stopped",
    ), "Discover collectors"))
    hosts = {}
    for reservation in inventory["Reservations"]:
        for instance in reservation["Instances"]:
            name = next((tag["Value"] for tag in instance.get("Tags", [])
                         if tag["Key"] == "Name"), "")
            instance_id = instance["InstanceId"]
            if (name in hosts or name not in EXPECTED_HOSTS
                    or instance_id in hosts.values()
                    or not re.fullmatch(r"i-[0-9a-f]{17}", instance_id)
                    or instance["State"]["Name"] != "running"
                    or instance["Architecture"] != "arm64"):
                raise RolloutError("Expected only the two running ARM64 collectors")
            hosts[name] = instance_id
    if hosts.keys() != EXPECTED_HOSTS:
        raise RolloutError("Expected both managed collectors")
    return sorted(hosts.items())


def artifact_identity(archive):
    with archive.open("rb") as file:
        archive_digest = hashlib.file_digest(file, "sha256").hexdigest()
    with tarfile.open(archive, "r:gz") as bundle:
        members = bundle.getmembers()
        if len(members) != 1 or members[0].name != "recount-collector" or not members[0].isfile():
            raise RolloutError("Expected a single collector executable in the archive")
        with bundle.extractfile(members[0]) as binary:
            binary_digest = hashlib.file_digest(binary, "sha256").hexdigest()
    manifest = HOST_SCRIPT.parents[3] / "Cargo.toml"
    version = tomllib.loads(manifest.read_text())["workspace"]["package"]["version"]
    return archive_digest, binary_digest, f"recount-collector {version}"


def run_on_host(name, instance_id, mode, arguments=(), version="", url=""):
    invocation = "bash -s -- " + shlex.join([mode, *arguments])
    command = (f"{invocation} <<'RECOUNT_HOST_SCRIPT'\n"
               f"download_url={shlex.quote(url)}\n{HOST_SCRIPT.read_text()}\nRECOUNT_HOST_SCRIPT")
    response = json.loads(checked(aws(
        "ssm", "send-command",
        payload={
            "DocumentName": DOC,
            "InstanceIds": [instance_id],
            "TimeoutSeconds": DELIVERY_TIMEOUT,
            "Parameters": {"commands": [command], "executionTimeout": [str(EXECUTION_TIMEOUT)]},
            "Comment": f"Recount release: {mode} {name}",
        },
    ), f"{name}: send {mode} command"))
    command_id = response["Command"]["CommandId"]
    deadline = time.monotonic() + DELIVERY_TIMEOUT + EXECUTION_TIMEOUT + 15
    while time.monotonic() < deadline:
        result = aws("ssm", "get-command-invocation", "--command-id", command_id,
                     "--instance-id", instance_id)
        if error_code(result) != "InvocationDoesNotExist":
            status = json.loads(checked(result, f"{name}: read {mode} status"))
            if status["Status"] == "Success":
                evidence = ("Installed collector is active" if mode == "check"
                            else f"{version}: active; fresh export accepted")
                if status["StandardOutputContent"].strip() != evidence:
                    raise RolloutError(f"{name}: {mode} did not report required evidence")
                print(f"{name}: {evidence}", flush=True)
                return
            if status["Status"] not in {"Pending", "InProgress", "Delayed"}:
                raise RolloutError(f"{name}: {mode} failed ({status['Status']}, "
                                   f"exit {status['ResponseCode']}); SSM command {command_id}")
        time.sleep(5)
    raise RolloutError(f"{name}: {mode} timed out; SSM command {command_id}")


def rollout(mode, archive):
    account = os.environ.get("AWS_ACCOUNT_ID", "")
    if (not re.fullmatch(r"[0-9]{12}", account)
            or not all(os.environ.get(key) for key in
                       ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"))):
        raise RolloutError("Missing the temporary collector rollout credentials or AWS account")
    caller = json.loads(checked(aws("sts", "get-caller-identity"), "Identify AWS caller"))
    if caller["Account"] != account:
        raise RolloutError("AWS credentials belong to the wrong account")
    hosts = fleet()
    if mode == "check":
        for name, instance_id in hosts:
            run_on_host(name, instance_id, mode)
        return
    archive_digest, binary_digest, version = artifact_identity(archive)
    arguments = [binary_digest, version]
    if mode == "verify":
        for name, instance_id in hosts:
            run_on_host(name, instance_id, mode, arguments, version)
        return

    bucket = f"recount-collector-transfer-{account}"
    key = f"release-collectors/{uuid.uuid4()}/recount-collector-arm64.tar.gz"
    checked(aws("s3api", "put-object", "--bucket", bucket, "--key", key,
                "--expected-bucket-owner", account, "--body", str(archive),
                "--server-side-encryption", "AES256"), "Stage collector archive")
    try:
        url = checked(aws("s3", "presign", f"s3://{bucket}/{key}", "--expires-in", "1200"),
                      "Sign collector download URL")
        if not re.fullmatch(r'https://[A-Za-z0-9._~:/?%&=+-]+', url):
            raise RolloutError("Expected a signed HTTPS download URL")
        for name, instance_id in hosts:
            run_on_host(name, instance_id, mode, [*arguments, archive_digest], version, url)
    finally:
        result = aws("s3api", "delete-object", "--bucket", bucket, "--key", key,
                     "--expected-bucket-owner", account)
        if sys.exc_info()[0] is None:
            checked(result, "Delete staged collector archive")
        elif result.returncode:
            print("Could not delete the staged archive; bucket lifecycle will expire it.", file=sys.stderr)


if __name__ == "__main__":
    args = sys.argv[1:]
    try:
        if args == ["check"]:
            rollout("check", None)
        elif len(args) == 2 and args[0] in {"upgrade", "verify"}:
            rollout(args[0], Path(args[1]))
        else:
            sys.exit(f"Usage: {sys.argv[0]} check | (upgrade|verify) COLLECTOR_ARCHIVE")
    except RolloutError as error:
        sys.exit(str(error))
