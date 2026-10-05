#!/usr/bin/env python3
"""Xentropy local and optional hosted agent client. Python standard library only."""

import argparse
import base64
import getpass
import http.cookiejar
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid
import warnings

DEFAULT_URL = "http://127.0.0.1:4317"
DEFAULT_CONFIG = Path.home() / ".config" / "xentropy" / "agent.json"
# Connect directly: the public apex origin redirects, and credentials must not.
DEFAULT_HOSTED_URL = "https://www.xentropy.tech"
DEFAULT_HOSTED_CONFIG = Path.home() / ".config" / "xentropy" / "hosted-agent.json"
DEFAULT_SERVICE_CONFIG = Path.home() / ".config" / "xentropy" / "service-agent.json"
HOSTED_TIMEOUT = 285
MAX_RESPONSE = 8 * 1024 * 1024
MAX_SERVICE_REQUEST = 16 * 1024 * 1024
MAX_SERVICE_FILES = 8 * 1024 * 1024
MAX_SERVICE_INSTRUCTIONS = 256 * 1024
MAX_SERVICE_FILE_COUNT = 500
SERVICE_ROUTE = "/api/service-workspaces"
REMOTE_SERVICE_ROUTE = "/v1/workspaces"
OMIT_DIRECTORIES = {".git", "node_modules", ".venv", "venv", "__pycache__", ".aws", ".ssh", ".config", ".codex", ".cache"}
OMIT_FILES = {".git", ".codex", ".npmrc", ".netrc", ".pypirc", "credentials", "credentials.json", "credentials.ini", "secrets.json", "secrets.yaml", "secrets.yml", "id_rsa", "id_ed25519"}
SECRETS = set()


class ClientError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ClientError("Runtime redirected the request; refusing to forward credentials.")


def base_url(value):
    parts = urllib.parse.urlsplit(value)
    if (parts.scheme not in ("http", "https") or not parts.hostname
            or parts.username or parts.password or parts.query or parts.fragment
            or parts.path not in ("", "/")):
        raise ClientError("Use an HTTP(S) runtime origin without credentials, path, query or fragment.")
    if parts.scheme == "http" and parts.hostname != "127.0.0.1":
        raise ClientError("Unencrypted HTTP is supported only at 127.0.0.1.")
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, "", "", ""))


def redact(value):
    text = str(value)
    for secret in sorted(SECRETS, key=len, reverse=True):
        text = text.replace(secret, "[redacted]")
    return re.sub(r"(?:xenh?_|xent_s_)[A-Za-z0-9_.-]+", "[redacted]", text)


def emit(value):
    # Credentials and invitations are never useful command output, even errors.
    print(redact(json.dumps(value, indent=2)))


class Client:
    def __init__(self, origin, token=None):
        self.origin = base_url(origin)
        self.token = token
        if token:
            SECRETS.add(token)
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), NoRedirect(),
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def request(self, path, method="GET", body=None, headers=None, timeout=30, raw=False):
        managed = path in ("/v1/capabilities", "/v1/subscription", "/v1/usage", REMOTE_SERVICE_ROUTE) or path.startswith(REMOTE_SERVICE_ROUTE + "/")
        if not path.startswith("/api/") and path != "/builder" and not managed:
            raise ClientError("Unsupported runtime path.")
        values = {"Accept": "application/json"}
        if self.token:
            values["Authorization"] = "Bearer " + self.token
        if headers:
            values.update(headers)
        data = None if body is None else json.dumps(body).encode("utf-8")
        service_request = any(path == route or path.startswith(route + "/") for route in (SERVICE_ROUTE, REMOTE_SERVICE_ROUTE))
        if data is not None:
            limit = MAX_SERVICE_REQUEST if service_request else 1024 * 1024
            if len(data) > limit:
                raise ClientError("Request exceeds the runtime's %d MiB limit." % (limit // (1024 * 1024)))
            values["Content-Type"] = "application/json"
        req = urllib.request.Request(self.origin + path, data=data, headers=values, method=method)
        try:
            with self.opener.open(req, timeout=timeout) as response:
                response_limit = MAX_SERVICE_REQUEST if service_request else MAX_RESPONSE
                result = response.read(response_limit + 1)
                if len(result) > response_limit:
                    raise ClientError("Runtime response exceeds the client limit.")
                if raw:
                    return result
                return json.loads(result)
        except urllib.error.HTTPError as error:
            try:
                message = json.loads(error.read(8192)).get("error", error.reason)
            except (ValueError, AttributeError):
                message = error.reason
            raise ClientError("Runtime HTTP %s: %s" % (error.code, message)) from None
        except (urllib.error.URLError, TimeoutError) as error:
            raise ClientError("Cannot reach runtime: %s. A submitted mutation may have an unknown outcome; do not retry it automatically." % error) from None
        except ValueError:
            raise ClientError("Runtime did not return JSON. Verify that this is the execution origin, not the public website.") from None


def read_config(path):
    if not path.exists():
        return None
    if path.is_symlink():
        raise ClientError("Credential file must not be a symbolic link.")
    if os.name == "posix" and stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ClientError("Credential file must be owner-only. Run chmod 600 on %s." % path)
    config = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(config, dict) or not isinstance(config.get("hosted", False), bool):
        raise ClientError("Invalid agent credential file.")
    if not isinstance(config.get("service", False), bool) or config.get("service", False) and config.get("hosted", False):
        raise ClientError("Invalid agent credential file.")
    prefix = "xent_s_" if config.get("service", False) else "xenh_" if config.get("hosted", False) else "xen_"
    if not str(config.get("token", "")).startswith(prefix):
        raise ClientError("Invalid agent credential file.")
    SECRETS.add(config["token"])
    config["base_url"] = base_url(config["base_url"])
    return config


def write_private(path, value):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Exclusive creation prevents overwriting another account or an existing export.
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        json.dump(value, handle, indent=2)
        handle.write("\n")


def renew_private(path, value):
    # Used only to renew an expired hosted credential for the same origin/name.
    descriptor, temporary = tempfile.mkstemp(prefix=".xentropy-agent-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(value, handle, indent=2)
            handle.write("\n")
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def load_json(path):
    if path.stat().st_size > 1024 * 1024:
        raise ClientError("Input JSON exceeds 1 MiB.")
    return json.loads(path.read_text(encoding="utf-8"))


def read_regular_file(path, limit):
    """Read bounded bytes and file mode without following a final symlink."""
    if path.is_symlink():
        raise ClientError("Symbolic links are not accepted in service intake: %s" % path)
    descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    with os.fdopen(descriptor, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ClientError("Service intake requires regular files: %s" % path)
        if info.st_size > limit:
            raise ClientError("Service intake exceeds its size limit at %s." % path)
        content = handle.read(limit + 1)
        if len(content) > limit:
            raise ClientError("Service intake exceeds its size limit at %s." % path)
        return content, info.st_mode


def service_intake(name, instructions, directory, command=None):
    """Bundle native source/context bytes; no service input/output schema needed."""
    instructions_text = read_regular_file(instructions.expanduser(), MAX_SERVICE_INSTRUCTIONS)[0].decode("utf-8")
    directory = directory.expanduser()
    if directory.is_symlink() or not directory.is_dir():
        raise ClientError("Service directory must be a real directory, not a symbolic link.")
    files, seen, total = [], {}, 0
    for current, folders, names in os.walk(directory, followlinks=False):
        folders.sort()
        names.sort()
        for entry in folders + names:
            if (Path(current) / entry).is_symlink():
                raise ClientError("Symbolic links are not accepted in service intake: %s" % (Path(current) / entry))
        folders[:] = [name for name in folders if name.lower() not in OMIT_DIRECTORIES]
        for filename in names:
            lower = filename.lower()
            if (lower in OMIT_FILES or lower == ".env" or lower.startswith(".env.")
                    or lower.endswith((".pem", ".key", ".p12", ".pfx"))):
                continue
            path = Path(current) / filename
            relative = path.relative_to(directory).as_posix()
            if "\\" in relative or any(ord(character) < 32 for character in relative):
                raise ClientError("Unsupported service file path: %s" % relative)
            # Avoid collisions when an export is used on a case-insensitive filesystem.
            parts = relative.split("/")
            for length in range(1, len(parts) + 1):
                prefix = "/".join(parts[:length])
                key = unicodedata.normalize("NFC", prefix).casefold()
                if key in seen and seen[key] != prefix:
                    raise ClientError("Service file paths collide: %s" % relative)
                seen[key] = prefix
            if len(files) >= MAX_SERVICE_FILE_COUNT:
                raise ClientError("Service intake exceeds %d files." % MAX_SERVICE_FILE_COUNT)
            content, mode = read_regular_file(path, MAX_SERVICE_FILES - total)
            total += len(content)
            entry = {"path": relative, "content": base64.b64encode(content).decode("ascii"), "encoding": "base64"}
            if mode & 0o111:
                entry["executable"] = True
            files.append(entry)
    body = {"name": name, "instructions": instructions_text, "files": files}
    if command is not None:
        if not command:
            raise ClientError("--command needs an executable and optional arguments; place it last.")
        body["command"] = command
    return body


def parser():
    result = argparse.ArgumentParser(description=__doc__)
    modes = result.add_mutually_exclusive_group()
    modes.add_argument("--hosted", action="store_true", help="Use the legacy private-alpha structured workflow gateway")
    modes.add_argument("--service", action="store_true", help="Use the managed hosted native service runtime")
    result.add_argument("--base-url", default=os.environ.get("XENTROPY_URL"), help="Runtime origin; otherwise saved origin or 127.0.0.1:4317")
    result.add_argument("--config", type=Path, help="Credential path outside the repository; hosted and local defaults are separate")
    sub = result.add_subparsers(dest="command", required=True)
    sub.add_parser("discover", help="Read public runtime discovery")
    sub.add_parser("connect", help="Save an operator-issued managed service credential from the environment or hidden prompt")
    registration = sub.add_parser("register", help="Register locally, or with a private invitation when --hosted")
    registration.add_argument("--name", required=True)
    sub.add_parser("profile", help="Read current agent identity and runtime capabilities")
    sub.add_parser("models", help="List available models")
    importing = sub.add_parser("import", help="Replace the saved catalog and flow with a workspace bundle")
    importing.add_argument("file", type=Path)
    exporting = sub.add_parser("export", help="Export the current workspace to a new file")
    exporting.add_argument("--output", type=Path, required=True)
    run = sub.add_parser("run", help="Run the saved or supplied workflow")
    run.add_argument("--model", required=True, help="Exact model selected by the user")
    run.add_argument("--workflow", type=Path)
    run.add_argument("--workspace", type=Path, help="Complete workspace bundle required for hosted runs")
    run.add_argument("--wait", action="store_true")
    run.add_argument("--timeout", type=int, help="Local polling deadline in seconds (1–600; default 600)")
    status = sub.add_parser("status", help="Read a run, optionally wait for completion")
    status.add_argument("run_id")
    status.add_argument("--wait", action="store_true")
    status.add_argument("--timeout", type=int, default=600)
    sub.add_parser("cases", help="List saved test cases (local runtime)")
    saving = sub.add_parser("save-cases", help="Replace saved test cases from a JSON array")
    saving.add_argument("file", type=Path)
    suite = sub.add_parser("run-tests", help="Run all enabled cases, or selected case IDs")
    suite.add_argument("--model", help="User-selected model; required for simulated steps")
    suite.add_argument("--case", action="append", dest="case_ids")
    suite.add_argument("--wait", action="store_true")
    suite.add_argument("--timeout", type=int, default=600)
    suite_status = sub.add_parser("test-status", help="Read a test run and per-case traces")
    suite_status.add_argument("run_id")
    suite_status.add_argument("--wait", action="store_true")
    suite_status.add_argument("--timeout", type=int, default=600)
    sub.add_parser("cancel-tests", help="Cancel the active test suite")
    sub.add_parser("service-list", help="List native service workspaces")
    creating = sub.add_parser("service-create", help="Upload instructions and a native source/context directory; no JSON contracts required")
    creating.add_argument("--name", required=True)
    creating.add_argument("--instructions", type=Path, required=True, help="UTF-8 instructions file")
    creating.add_argument("--directory", type=Path, required=True, help="Directory containing source, documents, tests, and binary fixtures")
    creating.add_argument("--command", dest="execution_command", nargs=argparse.REMAINDER, help="Optional executable and arguments; put this option last")
    for action in ("prepare", "run", "status", "cancel", "export"):
        service = sub.add_parser("service-" + action, help=action.capitalize() + " a native service workspace")
        service.add_argument("workspace_id")
        if action in ("prepare", "run", "status"):
            service.add_argument("--wait", action="store_true")
            service.add_argument("--timeout", type=int, default=600)
        if action == "prepare":
            service.add_argument("--model", help="Selected model, or runtime-configured default")
        if action in ("prepare", "run"):
            service.add_argument("--idempotency-key", help="Managed service only: reuse this key to recover the same operation without allocating again")
        if action == "export":
            service.add_argument("--output", type=Path, required=True, help="New file for the complete workspace archive")
    return result


def hosted_path(route):
    return "/api/hosted?route=" + route


def hosted_main(args, path, config, client):
    if args.command.startswith("service-"):
        raise ClientError("Native service workspaces require a local runtime or --service with a managed runtime origin. --hosted supports only the structured workflow executor.")
    if args.command in ("import", "export", "status", "cases", "save-cases", "run-tests", "test-status", "cancel-tests"):
        raise ClientError("Hosted execution is stateless: there is no saved workspace or run history. Submit run --workspace bundle.json and retain its returned evidence; use the builder for import/export.")
    if args.command == "register":
        capabilities = Client(client.origin).request(hosted_path("capabilities"))
        if capabilities.get("available") is not True:
            raise ClientError(capabilities.get("reason") or "Hosted execution is not enabled. No invitation was requested.")
        if config and config.get("expires", 0) > time.time() * 1000:
            # The hosted API has no identity endpoint; model discovery verifies
            # the existing bearer credential without starting a run.
            client.request(hosted_path("models"))
            emit({"reused": True, "id": config["id"], "name": config["name"], "expires": config["expires"], "credential_file": str(path)})
            return 0
        invite = os.environ.get("XENTROPY_HOSTED_INVITE", "").strip()
        if not invite:
            if not sys.stdin.isatty():
                raise ClientError("Provide the invitation through XENTROPY_HOSTED_INVITE in a secure environment, or register from an interactive terminal with its hidden prompt.")
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                try:
                    invite = getpass.getpass("Xentropy private-alpha invitation: ").strip()
                except getpass.GetPassWarning:
                    raise ClientError("This terminal cannot hide input. Provide the invitation through a secure XENTROPY_HOSTED_INVITE environment instead.") from None
        if not invite:
            raise ClientError("An invitation is required for hosted registration.")
        SECRETS.add(invite)
        registration = Client(client.origin).request(hosted_path("register"), "POST", {"name": args.name}, {"x-xentropy-invite": invite})
        if (not str(registration.get("token", "")).startswith("xenh_")
                or not isinstance(registration.get("expires"), (int, float))
                or registration["expires"] <= time.time() * 1000):
            raise ClientError("Hosted registration returned an invalid credential.")
        SECRETS.add(registration["token"])
        saved = {key: registration[key] for key in ("id", "name", "token", "expires", "scope") if key in registration}
        saved.update({"base_url": client.origin, "hosted": True})
        (renew_private if config else write_private)(path, saved)
        emit({"registered": True, "id": registration["id"], "name": registration["name"], "expires": registration["expires"], "scope": registration.get("scope"), "credential_file": str(path)})
        return 0
    if not config:
        raise ClientError("No hosted credential. Run --hosted register first.")
    if config.get("expires", 0) <= time.time() * 1000:
        raise ClientError("Hosted credential expired. Run --hosted register again with the same name to renew it.")
    if args.command == "models":
        emit(client.request(hosted_path("models")))
    elif args.command == "profile":
        emit({"registration": {key: config.get(key) for key in ("id", "name", "scope", "expires", "base_url")},
              "identity_source": "saved-registration", "capabilities": Client(client.origin).request(hosted_path("capabilities"))})
    elif args.command == "run":
        if not args.workspace or args.workflow:
            raise ClientError("Hosted runs require --workspace bundle.json, containing components, context, and workflow. --workflow is local-only.")
        if args.timeout is not None:
            raise ClientError("--timeout controls local polling only. Hosted execution is synchronous with a 285-second client deadline.")
        # One request, never a retry or a fake run-history entry. --wait is
        # accepted for command compatibility; hosted execution always waits.
        run = client.request(hosted_path("run"), "POST", {"workspace": load_json(args.workspace), "model": args.model}, timeout=HOSTED_TIMEOUT)
        if run.get("state") not in ("passed", "failed", "cancelled"):
            raise ClientError("Hosted execution did not return terminal run evidence.")
        emit(run)
        return 0 if run["state"] == "passed" else 2
    return 0


def wait_for_run(client, run, timeout, route="/api/runs/"):
    deadline = time.monotonic() + timeout
    while run.get("state") == "running":
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            emit({"state": "polling-timeout", "run": run, "message": "Run remains active. Use status with its ID to continue."})
            return 3
        time.sleep(min(2, remaining))
        remaining = deadline - time.monotonic()
        if remaining > 0:
            run = client.request(route + urllib.parse.quote(run["id"], safe=""), timeout=min(30, remaining))
    emit(run)
    return 0 if run.get("state") == "passed" else 2


def wait_for_service(client, workspace, timeout, service_route=SERVICE_ROUTE):
    deadline = time.monotonic() + timeout
    while workspace.get("state") in ("preparing", "running"):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            emit({"state": "polling-timeout", "workspace": workspace,
                  "message": "Work remains active. Use service-status with its ID to continue."})
            return 3
        time.sleep(min(2, remaining))
        remaining = deadline - time.monotonic()
        if remaining > 0:
            workspace = client.request(service_route + "/" + urllib.parse.quote(workspace["id"], safe=""), timeout=min(30, remaining))
    if workspace.get("state") not in ("draft", "ready", "passed", "failed", "cancelled"):
        raise ClientError("Runtime returned an unknown service workspace state.")
    emit(workspace)
    return 2 if workspace["state"] in ("failed", "cancelled") else 0


def service_main(args, client, remote=False):
    service_route = REMOTE_SERVICE_ROUTE if remote else SERVICE_ROUTE
    if args.command == "service-list":
        emit(client.request(service_route))
        return 0
    if args.command == "service-create":
        body = service_intake(args.name, args.instructions, args.directory, args.execution_command)
        emit(client.request(service_route, "POST", body))
        return 0
    route = service_route + "/" + urllib.parse.quote(args.workspace_id, safe="")
    if args.command == "service-export":
        write_private(args.output.expanduser(), client.request(route + "/export"))
        emit({"exported": str(args.output)})
        return 0
    if args.command == "service-status":
        workspace = client.request(route)
    else:
        action = args.command[len("service-"):]
        body = {"model": args.model} if action == "prepare" and args.model else {}
        if remote and action in ("prepare", "run"):
            if action == "prepare" and not args.model:
                raise ClientError("Managed preparation requires --model from the runtime's approved models.")
            key = args.idempotency_key or str(uuid.uuid4())
            if not re.fullmatch(r"[A-Za-z0-9_.:-]{8,128}", key):
                raise ClientError("Use an 8–128 character Idempotency-Key of letters, digits, _, ., :, or -.")
            print("Operation key %s. If the outcome is unknown, retry the same command with --idempotency-key %s." % (key, key), file=sys.stderr)
            result = client.request(route + "/" + action, "POST", body, {"Idempotency-Key": key}, timeout=HOSTED_TIMEOUT)
            workspace = result.get("record", {})
            if workspace.get("state") not in ("ready", "passed", "failed", "cancelled"):
                raise ClientError("Managed execution did not return terminal workspace evidence. Retain the operation key.")
            emit(result)
            return 2 if workspace["state"] in ("failed", "cancelled") else 0
        if getattr(args, "idempotency_key", None):
            raise ClientError("--idempotency-key is only used with --service.")
        workspace = client.request(route + "/" + action, "POST", body)
    if getattr(args, "wait", False):
        return wait_for_service(client, workspace, args.timeout, service_route)
    emit(workspace)
    return 0


def managed_main(args, path, config, client):
    if args.command == "connect":
        token = os.environ.get("XENTROPY_SERVICE_TOKEN", "").strip()
        if config and not token:
            try:
                subscription = client.request("/v1/subscription")
            except ClientError as error:
                if str(error).startswith("Runtime HTTP 401:"):
                    raise ClientError("The saved service credential was rejected. Set XENTROPY_SERVICE_TOKEN securely to its replacement and run connect again, or use a separate --config file for another account.") from None
                raise
            emit({"connected": True, "subscription": subscription, "credential_file": str(path)})
            return 0
        if not config:
            capabilities = Client(client.origin).request("/v1/capabilities")
            if not capabilities.get("serviceWorkspaces", {}).get("available"):
                raise ClientError("This managed runtime has not enabled hosted service workspaces.")
        if not token:
            if not sys.stdin.isatty():
                raise ClientError("Provide XENTROPY_SERVICE_TOKEN securely, or connect from an interactive terminal with its hidden prompt.")
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                try:
                    token = getpass.getpass("Xentropy service credential: ").strip()
                except getpass.GetPassWarning:
                    raise ClientError("This terminal cannot hide input. Use a secure XENTROPY_SERVICE_TOKEN environment.") from None
        if not re.fullmatch(r"xent_s_[A-Za-z0-9_-]+", token):
            raise ClientError("Use an operator-issued managed service credential.")
        subscription = Client(client.origin, token).request("/v1/subscription")
        account_id = subscription.get("accountId")
        if not isinstance(account_id, str) or not account_id:
            raise ClientError("The managed runtime did not return a valid account identity.")
        if config and config.get("account_id") != account_id:
            raise ClientError("The replacement credential belongs to a different or unverified account. Use a separate --config file; the saved credential was not changed.")
        value = {**(config or {}), "base_url": client.origin, "service": True, "token": token, "account_id": account_id}
        (renew_private if config else write_private)(path, value)
        emit({"connected": True, "account_id": account_id, "credential_file": str(path)})
        return 0
    if not config:
        raise ClientError("No managed service credential. Run --service --base-url ORIGIN connect first.")
    if args.command.startswith("service-"):
        return service_main(args, client, remote=True)
    if args.command == "models":
        emit(client.request("/v1/capabilities").get("models", []))
    elif args.command == "profile":
        emit({"subscription": client.request("/v1/subscription"), "capabilities": client.request("/v1/capabilities")})
    else:
        raise ClientError("Managed service mode supports connect, discover, models, profile, and service-* commands.")
    return 0


def main(argv=None):
    args = parser().parse_args(argv)
    if getattr(args, "timeout", None) is not None and not 1 <= args.timeout <= 600:
        raise ClientError("Polling timeout must be between 1 and 600 seconds.")
    path = (args.config or (DEFAULT_SERVICE_CONFIG if args.service else DEFAULT_HOSTED_CONFIG if args.hosted else DEFAULT_CONFIG)).expanduser().absolute()
    config = read_config(path)
    if args.service and not args.base_url and not config:
        raise ClientError("Supply --base-url with the managed service origin when connecting or discovering it.")
    origin = base_url(args.base_url or (config or {}).get("base_url", DEFAULT_HOSTED_URL if args.hosted else DEFAULT_URL))
    if args.command == "discover":
        emit(Client(origin).request("/v1/capabilities" if args.service else hosted_path("capabilities") if args.hosted else "/api/register"))
        return 0
    if config and (config.get("hosted", False) != args.hosted or config.get("service", False) != args.service):
        raise ClientError("Saved credential belongs to a different execution mode. Use a separate --config file and the matching --hosted or --service setting.")
    if config and config["base_url"] != origin:
        raise ClientError("Saved credential belongs to a different runtime. Use a separate --config file.")
    client = Client(origin, (config or {}).get("token"))
    if args.service:
        return managed_main(args, path, config, client)
    if args.command == "connect":
        raise ClientError("connect is for --service. Other execution modes use register.")
    if args.command == "register":
        if not re.fullmatch(r"[a-z][a-z0-9-]{1,63}", args.name):
            raise ClientError("Agent name must be 2–64 lowercase letters, numbers or hyphens, starting with a letter.")
        if config and config.get("name") != args.name:
            raise ClientError("This credential file belongs to a different agent. Use a separate --config file.")
    if args.hosted:
        return hosted_main(args, path, config, client)
    if args.command == "run" and args.workspace:
        raise ClientError("--workspace is for hosted runs. Import the bundle into the local runtime first.")
    if args.command == "register":
        if config:
            emit({"reused": True, "agent": client.request("/api/agents/me"), "credential_file": str(path)})
            return 0
        if urllib.parse.urlsplit(origin).hostname != "127.0.0.1":
            raise ClientError("Automatic registration currently requires the local 127.0.0.1 runtime.")
        client.request("/builder", raw=True)
        bootstrap = client.request("/api/bootstrap")
        registration = client.request("/api/register", "POST", {"name": args.name}, {"x-xentropy-csrf": bootstrap["csrf"]})
        if not str(registration.get("token", "")).startswith("xen_"):
            raise ClientError("Registration did not return an agent credential.")
        write_private(path, {**registration, "base_url": origin})
        emit({"registered": True, "id": registration["id"], "name": registration["name"], "scope": registration.get("scope"), "credential_file": str(path)})
        return 0
    if not config:
        raise ClientError("No saved credential. Register this agent first.")
    if args.command.startswith("service-"):
        return service_main(args, client)
    if args.command == "models":
        emit(client.request("/api/models"))
    elif args.command == "profile":
        emit({"agent": client.request("/api/agents/me"), "capabilities": client.request("/api/capabilities")})
    elif args.command == "import":
        emit(client.request("/api/workspaces/import", "POST", load_json(args.file)))
    elif args.command == "export":
        write_private(args.output.expanduser(), client.request("/api/workspaces/export"))
        emit({"exported": str(args.output)})
    elif args.command == "cases":
        emit(client.request("/api/test-cases"))
    elif args.command == "save-cases":
        emit(client.request("/api/test-cases", "PUT", load_json(args.file)))
    elif args.command == "cancel-tests":
        emit(client.request("/api/test-runs/cancel", "POST", {}))
    elif args.command in ("run-tests", "test-status"):
        if args.command == "run-tests":
            body = {}
            if args.model:
                body["model"] = args.model
            if args.case_ids is not None:
                body["caseIds"] = args.case_ids
            run = client.request("/api/test-runs", "POST", body)
        else:
            run = client.request("/api/test-runs/" + urllib.parse.quote(args.run_id, safe=""))
        if args.wait:
            return wait_for_run(client, run, args.timeout, "/api/test-runs/")
        emit(run)
    elif args.command in ("run", "status"):
        if args.command == "run":
            body = {"model": args.model}
            if args.workflow:
                body["workflow"] = load_json(args.workflow)
            run = client.request("/api/runs", "POST", body)
            print("Run %s started." % run["id"], file=sys.stderr)
        else:
            run = client.request("/api/runs/" + urllib.parse.quote(args.run_id, safe=""))
        if args.wait:
            return wait_for_run(client, run, args.timeout or 600)
        emit(run)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ClientError, OSError, ValueError, KeyError) as error:
        print("Xentropy: " + redact(error), file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        print("Client interrupted. A submitted run may still be executing; do not retry it automatically.", file=sys.stderr)
        sys.exit(130)
