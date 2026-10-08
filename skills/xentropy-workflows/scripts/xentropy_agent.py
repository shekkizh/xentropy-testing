#!/usr/bin/env python3
"""Xentropy hosted platform agent client. Python standard library only."""

import argparse
import base64
import getpass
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

DEFAULT_CONFIG = Path.home() / ".config" / "xentropy" / "service-agent.json"
HOSTED_TIMEOUT = 285
MAX_RESPONSE = 8 * 1024 * 1024
MAX_SERVICE_REQUEST = 16 * 1024 * 1024
MAX_SERVICE_FILES = 8 * 1024 * 1024
MAX_SERVICE_INSTRUCTIONS = 256 * 1024
MAX_SERVICE_FILE_COUNT = 500
SERVICE_ROUTE = "/v1/workspaces"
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


def emit_files(value):
    # File contents are evidence, so never silently rewrite credential-like source.
    # Refuse actual connected credentials instead of changing bytes in the response.
    serialized = json.dumps(value, indent=2)
    contents = [serialized.encode("utf-8")]
    for entry in value.get("files", []):
        content = entry.get("content", "")
        contents.append(base64.b64decode(content, validate=True) if entry.get("encoding") == "base64" else content.encode("utf-8"))
    if any(secret.encode("utf-8") in content for secret in SECRETS for content in contents):
        raise ClientError("Workspace files contain a connected credential; refusing to print it. Remove that credential from the workspace and rotate it.")
    print(serialized)


class Client:
    def __init__(self, origin, token=None):
        self.origin = base_url(origin)
        self.token = token
        if token:
            SECRETS.add(token)
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), NoRedirect())

    def request(self, path, method="GET", body=None, headers=None, timeout=30, raw=False):
        route = urllib.parse.urlsplit(path).path
        supported = route in ("/v1/capabilities", "/v1/plans", "/v1/subscription", "/v1/usage", SERVICE_ROUTE) or re.fullmatch(r"/v1/workspaces/[^/]+(?:/(?:files|prepare|run|cancel))?", route)
        if not supported:
            raise ClientError("Unsupported runtime path.")
        values = {"Accept": "application/json"}
        if self.token:
            values["Authorization"] = "Bearer " + self.token
        if headers:
            values.update(headers)
        data = None if body is None else json.dumps(body).encode("utf-8")
        service_request = route == SERVICE_ROUTE or route.startswith(SERVICE_ROUTE + "/")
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
            if error.code == 401 and session_token(self.token):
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
    if not isinstance(config, dict) or not (config.get("format") == 2 or (config.get("format") == 1 and config.get("remote") is True)):
        raise ClientError("Unsupported credential file. Connect to the hosted platform using a new --config path.")
    clerk = config.get("authentication") == "clerk"
    if (clerk and not session_token(config.get("token"))) or (not clerk and not re.fullmatch(r"xent_s_[A-Za-z0-9_-]+", str(config.get("token", "")))):
        raise ClientError("Invalid agent credential file.")
    SECRETS.add(config["token"])
    config["base_url"] = base_url(config["base_url"])
    return config


def write_private(path, value):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Exclusive creation prevents overwriting another account credential.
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
            # Keep uploaded paths portable across sandbox filesystems.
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
    result.add_argument("--base-url", default=os.environ.get("XENTROPY_SERVICE_URL"), help="Hosted service origin; required unless XENTROPY_SERVICE_URL or a saved config supplies it")
    result.add_argument("--config", type=Path, help="Private credential path outside the repository")
    sub = result.add_subparsers(dest="command", required=True)
    sub.add_parser("discover", help="Read public platform capabilities and credit tariffs")
    sub.add_parser("connect", help="Verify and save a Clerk session token or operator credential from the environment or hidden prompt")
    sub.add_parser("profile", help="Read current account and platform capabilities")
    sub.add_parser("models", help="List approved preparation models")
    sub.add_parser("plans", help="Read the current published credit tariffs")
    sub.add_parser("credits", help="Read the account subscription and remaining credits")
    usage = sub.add_parser("usage", help="Inspect operation and charge history")
    usage.add_argument("--limit", type=int, default=100, help="Number of operations, from 1 to 100")
    usage.add_argument("--before", help="Cursor from an earlier usage response")
    sub.add_parser("list", help="List hosted service workspaces")
    creating = sub.add_parser("create", help="Upload selected source and context files into a hosted workspace")
    creating.add_argument("--name", required=True)
    creating.add_argument("--instructions", type=Path, required=True, help="UTF-8 instructions file")
    creating.add_argument("--directory", type=Path, required=True, help="Directory containing source, documents, tests, and binary fixtures to upload")
    creating.add_argument("--command", dest="execution_command", nargs=argparse.REMAINDER, help="Optional executable and arguments; put this option last")
    for action in ("prepare", "run", "status", "cancel", "files"):
        service = sub.add_parser(action, help=action.capitalize() + " a native service workspace")
        service.add_argument("workspace_id")
        if action in ("prepare", "run", "status"):
            service.add_argument("--wait", action="store_true")
            service.add_argument("--timeout", type=int, default=600)
        if action == "prepare":
            service.add_argument("--model", help="Required approved preparation model")
        if action in ("prepare", "run"):
            service.add_argument("--idempotency-key", help="Reuse this key to recover the same operation without allocating again")
            service.add_argument("--credit-rate-version", help="Published 64-character rateVersion; rejects a changed price before admission")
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


def service_main(args, client):
    if args.command == "list":
        emit(client.request(SERVICE_ROUTE))
        return 0
    if args.command == "create":
        body = service_intake(args.name, args.instructions, args.directory, args.execution_command)
        emit(client.request(SERVICE_ROUTE, "POST", body))
        return 0
    route = SERVICE_ROUTE + "/" + urllib.parse.quote(args.workspace_id, safe="")
    if args.command == "files":
        emit_files(client.request(route + "/files"))
        return 0
    if args.command == "status":
        workspace = client.request(route)
    else:
        action = args.command
        body = {"model": args.model} if action == "prepare" and args.model else {}
        if action in ("prepare", "run"):
            if action == "prepare" and not args.model:
                raise ClientError("Hosted preparation requires --model from the platform's approved models.")
            if args.credit_rate_version:
                if not re.fullmatch(r"[a-f0-9]{64}", args.credit_rate_version):
                    raise ClientError("Use the published 64-character lowercase hexadecimal credit rate version.")
                body["creditRateVersion"] = args.credit_rate_version
            key = args.idempotency_key or str(uuid.uuid4())
            if not re.fullmatch(r"[A-Za-z0-9_.:-]{8,128}", key):
                raise ClientError("Use an 8–128 character Idempotency-Key of letters, digits, _, ., :, or -.")
            print("Operation key %s. If the outcome is unknown, retry the same command and parameters with --idempotency-key %s." % (key, key), file=sys.stderr)
            result = client.request(route + "/" + action, "POST", body, {"Idempotency-Key": key}, timeout=HOSTED_TIMEOUT)
            workspace = result.get("record", {})
            if workspace.get("state") not in ("ready", "passed", "failed", "cancelled"):
                raise ClientError("Hosted execution did not return terminal workspace evidence. Retain the operation key.")
            emit(result)
            return 2 if workspace["state"] in ("failed", "cancelled") else 0
        workspace = client.request(route + "/" + action, "POST", body)
    if getattr(args, "wait", False):
        return wait_for_service(client, workspace, args.timeout)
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
        value = {**(config or {}), "base_url": client.origin, "format": 2, "token": token, "account_id": account_id, "authentication": mode}
        value.pop("remote", None)  # Upgrade older hosted config files without retaining a mode switch.
        (renew_private if config else write_private)(path, value)
        result = {"connected": True, "account_id": account_id, "credential_file": str(path)}
        if mode == "clerk":
            result["session"] = "Short-lived Clerk session; obtain a fresh token and run connect again when it expires. No automatic refresh."
        emit(result)
        return 0
    if not config:
        raise ClientError("No managed service credential. Run --base-url ORIGIN connect first.")
    if args.command in ("list", "create", "prepare", "run", "status", "cancel", "files"):
        return service_main(args, client)
    if args.command == "models":
        emit(client.request("/v1/capabilities").get("models", []))
    elif args.command == "profile":
        emit({"subscription": client.request("/v1/subscription"), "capabilities": client.request("/v1/capabilities")})
    elif args.command == "credits":
        emit(client.request("/v1/subscription"))
    elif args.command == "usage":
        if not 1 <= args.limit <= 100:
            raise ClientError("Usage limit must be between 1 and 100.")
        query = {"limit": args.limit}
        if args.before:
            query["before"] = args.before
        emit(client.request("/v1/usage?" + urllib.parse.urlencode(query)))
    else:
        raise ClientError("Unsupported hosted platform command.")
    return 0


def main(argv=None):
    args = parser().parse_args(argv)
    if getattr(args, "timeout", None) is not None and not 1 <= args.timeout <= 600:
        raise ClientError("Polling timeout must be between 1 and 600 seconds.")
    path = (args.config or DEFAULT_CONFIG).expanduser().absolute()
    config = read_config(path)
    if not args.base_url and not config:
        raise ClientError("Supply --base-url or XENTROPY_SERVICE_URL with the hosted service origin, or use a saved hosted --config.")
    origin = base_url(args.base_url or config["base_url"])
    if args.command in ("discover", "plans"):
        emit(Client(origin).request("/v1/capabilities" if args.command == "discover" else "/v1/plans"))
        return 0
    if config and config["base_url"] != origin:
        raise ClientError("Saved credential belongs to a different runtime. Use a separate --config file.")
    return managed_main(args, path, config, Client(origin, (config or {}).get("token")))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ClientError, OSError, ValueError, KeyError) as error:
        print("Xentropy: " + redact(error), file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        print("Client interrupted. A submitted run may still be executing; do not retry it automatically.", file=sys.stderr)
        sys.exit(130)
