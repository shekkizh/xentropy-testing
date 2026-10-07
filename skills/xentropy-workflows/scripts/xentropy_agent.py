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


def session_token(value):
    # Syntax only; the runtime verifies signature, expiry, issuer and authorized party.
    return isinstance(value, str) and len(value) <= 32760 and bool(re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", value))


def redact(value):
    text = str(value)
    for secret in sorted(SECRETS, key=len, reverse=True):
        text = text.replace(secret, "[redacted]")
    return re.sub(r"(?:xen_|xent_s_)[A-Za-z0-9_.-]+", "[redacted]", text)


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
        if not path.startswith("/api/") and path != "/services" and not managed:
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
            if error.code == 401 and managed and session_token(self.token):
                raise ClientError("Runtime HTTP 401: Clerk session expired or was rejected. Obtain a fresh session token from the signed-in application, set XENTROPY_SERVICE_TOKEN securely, and run connect again. The helper cannot refresh Clerk sessions; retain any operation recovery key.") from None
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
    if not isinstance(config, dict) or config.get("format") != 1 or not isinstance(config.get("remote"), bool):
        raise ClientError("Unsupported credential file. Register/connect using a new --config path.")
    prefix = "xent_s_" if config["remote"] else "xen_"
    clerk = config["remote"] and config.get("authentication") == "clerk"
    if (clerk and not session_token(config.get("token"))) or (not clerk and not str(config.get("token", "")).startswith(prefix)):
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
            if lower in OMIT_FILES or lower == ".env" or lower.startswith(".env."):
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


def local_intake(name, instructions, directory, command=None, context_paths=None):
    """Persist paths only: never open, traverse, encode, or copy local context."""
    directory = directory.expanduser().resolve(strict=True)
    instructions = instructions.expanduser().resolve(strict=True)
    if not directory.is_dir() or not instructions.is_file():
        raise ClientError("Choose an existing working directory and instructions file.")
    paths = [instructions, *(path.expanduser().resolve(strict=True) for path in (context_paths or []))]
    if any(not path.is_file() and not path.is_dir() for path in paths):
        raise ClientError("Context paths must be existing regular files or directories.")
    body = {"name": name, "instructions": "Follow the instructions in " + json.dumps(str(instructions)) + ". Use the referenced files in place.",
            "directory": str(directory), "paths": list(dict.fromkeys(str(path) for path in paths))}
    if command is not None:
        if not command:
            raise ClientError("--command needs an executable and optional arguments; place it last.")
        body["command"] = command
    return body


def parser():
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("--remote", action="store_true", help="Use the managed hosted native service runtime")
    result.add_argument("--base-url", default=os.environ.get("XENTROPY_URL"), help="Runtime origin; otherwise saved origin or 127.0.0.1:4317")
    result.add_argument("--config", type=Path, help="Credential path outside the repository; hosted and local defaults are separate")
    sub = result.add_subparsers(dest="command", required=True)
    sub.add_parser("discover", help="Read public runtime discovery")
    sub.add_parser("connect", help="Verify and save a Clerk session token or legacy service credential from the environment or hidden prompt")
    registration = sub.add_parser("register", help="Register with the local runtime")
    registration.add_argument("--name", required=True)
    sub.add_parser("profile", help="Read current agent identity and runtime capabilities")
    sub.add_parser("models", help="List available models")
    sub.add_parser("list", help="List native service workspaces")
    creating = sub.add_parser("create", help="Reference an existing local directory, or upload files with --remote")
    creating.add_argument("--name", required=True)
    creating.add_argument("--instructions", type=Path, required=True, help="Existing instructions file; remote execution requires UTF-8 task text")
    creating.add_argument("--directory", type=Path, required=True, help="Directory containing source, documents, tests, and binary fixtures")
    creating.add_argument("--context", type=Path, action="append", help="Additional local file/folder path; repeat as needed")
    creating.add_argument("--command", dest="execution_command", nargs=argparse.REMAINDER, help="Optional executable and arguments; put this option last")
    for action in ("prepare", "run", "status", "cancel", "export"):
        service = sub.add_parser(action, help=action.capitalize() + " a native service workspace")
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


def wait_for_service(client, workspace, timeout, service_route=SERVICE_ROUTE):
    deadline = time.monotonic() + timeout
    while workspace.get("state") in ("preparing", "running"):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            emit({"state": "polling-timeout", "workspace": workspace,
                  "message": "Work remains active. Use status with its ID to continue."})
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
    if args.command == "list":
        emit(client.request(service_route))
        return 0
    if args.command == "create":
        if remote and args.context:
            raise ClientError("--context references local paths. For remote execution, select files in --directory.")
        body = service_intake(args.name, args.instructions, args.directory, args.execution_command) if remote else local_intake(args.name, args.instructions, args.directory, args.execution_command, args.context)
        emit(client.request(service_route, "POST", body))
        return 0
    route = service_route + "/" + urllib.parse.quote(args.workspace_id, safe="")
    if args.command == "export":
        write_private(args.output.expanduser(), client.request(route + "/export"))
        emit({"exported": str(args.output)})
        return 0
    if args.command == "status":
        workspace = client.request(route)
    else:
        action = args.command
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
            raise ClientError("--idempotency-key is only used with --remote.")
        workspace = client.request(route + "/" + action, "POST", body)
    if getattr(args, "wait", False):
        return wait_for_service(client, workspace, args.timeout, service_route)
    emit(workspace)
    return 0


def managed_main(args, path, config, client):
    if args.command == "connect":
        token = os.environ.get("XENTROPY_SERVICE_TOKEN", "").strip()
        mode = (config or {}).get("authentication", "service")
        if config and not token:
            try:
                subscription = client.request("/v1/subscription")
            except ClientError as error:
                if str(error).startswith("Runtime HTTP 401:"):
                    raise ClientError("The saved service credential or Clerk session was rejected or expired. Set XENTROPY_SERVICE_TOKEN securely to a fresh session token or replacement credential and run connect again, or use a separate --config file for another account.") from None
                raise
            emit({"connected": True, "subscription": subscription, "credential_file": str(path)})
            return 0
        if not config:
            capabilities = Client(client.origin).request("/v1/capabilities")
            mode = capabilities.get("authentication", {}).get("mode", "service")
            if mode == "operator-issued-bearer":
                mode = "service"
            if mode not in ("clerk", "service"):
                raise ClientError("Unsupported runtime authentication mode.")
            if not capabilities.get("serviceWorkspaces", {}).get("available"):
                raise ClientError("This managed runtime has not enabled hosted service workspaces.")
        if not token:
            if not sys.stdin.isatty():
                raise ClientError("Provide XENTROPY_SERVICE_TOKEN securely, or connect from an interactive terminal with its hidden prompt.")
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                try:
                    token = getpass.getpass("Clerk session token: " if mode == "clerk" else "Xentropy service credential: ").strip()
                except getpass.GetPassWarning:
                    raise ClientError("This terminal cannot hide input. Use a secure XENTROPY_SERVICE_TOKEN environment.") from None
        if mode == "clerk":
            if not session_token(token):
                raise ClientError("Use a current Clerk session JWT from the signed-in application, not a Clerk API key or operator credential.")
        elif not re.fullmatch(r"xent_s_[A-Za-z0-9_-]+", token):
            raise ClientError("Use an operator-issued managed service credential. Clerk runtimes require a separate --config file.")
        subscription = Client(client.origin, token).request("/v1/subscription")
        account_id = subscription.get("accountId")
        if not isinstance(account_id, str) or not account_id:
            raise ClientError("The managed runtime did not return a valid account identity.")
        if config and config.get("account_id") != account_id:
            raise ClientError("The replacement credential belongs to a different or unverified account. Use a separate --config file; the saved credential was not changed.")
        value = {**(config or {}), "base_url": client.origin, "remote": True, "format": 1, "token": token, "account_id": account_id, "authentication": mode}
        (renew_private if config else write_private)(path, value)
        result = {"connected": True, "account_id": account_id, "credential_file": str(path)}
        if mode == "clerk":
            result["session"] = "Short-lived Clerk session; obtain a fresh token and run connect again when it expires. No automatic refresh."
        emit(result)
        return 0
    if not config:
        raise ClientError("No managed service credential. Run --remote --base-url ORIGIN connect first.")
    if args.command in ("list", "create", "prepare", "run", "status", "cancel", "export"):
        return service_main(args, client, remote=True)
    if args.command == "models":
        emit(client.request("/v1/capabilities").get("models", []))
    elif args.command == "profile":
        emit({"subscription": client.request("/v1/subscription"), "capabilities": client.request("/v1/capabilities")})
    else:
        raise ClientError("Managed service mode supports connect, discover, models, profile, and workspace commands.")
    return 0


def main(argv=None):
    args = parser().parse_args(argv)
    if getattr(args, "timeout", None) is not None and not 1 <= args.timeout <= 600:
        raise ClientError("Polling timeout must be between 1 and 600 seconds.")
    path = (args.config or (DEFAULT_SERVICE_CONFIG if args.remote else DEFAULT_CONFIG)).expanduser().absolute()
    config = read_config(path)
    if args.remote and not args.base_url and not config:
        raise ClientError("Supply --base-url with the managed service origin when connecting or discovering it.")
    origin = base_url(args.base_url or (config or {}).get("base_url", DEFAULT_URL))
    if args.command == "discover":
        emit(Client(origin).request("/v1/capabilities" if args.remote else "/api/register"))
        return 0
    if config and config["remote"] != args.remote:
        raise ClientError("Saved credential belongs to a different execution mode. Use a separate --config file.")
    if config and config["base_url"] != origin:
        raise ClientError("Saved credential belongs to a different runtime. Use a separate --config file.")
    client = Client(origin, (config or {}).get("token"))
    if args.remote:
        return managed_main(args, path, config, client)
    if args.command == "connect":
        raise ClientError("connect requires --remote. Local execution uses register.")
    if args.command == "register":
        if not re.fullmatch(r"[a-z][a-z0-9-]{1,63}", args.name):
            raise ClientError("Agent name must be 2–64 lowercase letters, numbers or hyphens, starting with a letter.")
        if config:
            if config.get("name") != args.name:
                raise ClientError("This credential file belongs to a different agent. Use a separate --config file.")
            emit({"reused": True, "agent": client.request("/api/agents/me"), "credential_file": str(path)})
            return 0
        if urllib.parse.urlsplit(origin).hostname != "127.0.0.1":
            raise ClientError("Automatic registration requires the local 127.0.0.1 runtime.")
        client.request("/services", raw=True)
        bootstrap = client.request("/api/bootstrap")
        registration = client.request("/api/register", "POST", {"name": args.name}, {"x-xentropy-csrf": bootstrap["csrf"]})
        if not str(registration.get("token", "")).startswith("xen_"):
            raise ClientError("Registration did not return an agent credential.")
        write_private(path, {**registration, "base_url": origin, "format": 1, "remote": False})
        emit({"registered": True, "id": registration["id"], "name": registration["name"], "credential_file": str(path)})
        return 0
    if not config:
        raise ClientError("No saved credential. Register this agent first.")
    if args.command == "models":
        emit(client.request("/api/models"))
    elif args.command == "profile":
        emit({"agent": client.request("/api/agents/me"), "capabilities": client.request("/api/capabilities")})
    else:
        return service_main(args, client)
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
