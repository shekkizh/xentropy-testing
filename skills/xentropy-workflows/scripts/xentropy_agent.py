#!/usr/bin/env python3
"""Xentropy hosted platform agent client. Python standard library only."""

import argparse
import base64
from datetime import datetime
import getpass
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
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
AGENT_SCOPES = ("workspaces:read", "workspaces:write", "workspaces:run", "workspaces:prepare")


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


def agent_token(value):
    return isinstance(value, str) and bool(re.fullmatch(r"xent_a_[A-Za-z0-9_-]{43}", value))


def valid_expiry(value):
    if not isinstance(value, str) or not value.endswith("Z"):
        return False
    try:
        return datetime.fromisoformat(value[:-1] + "+00:00").timestamp() > 0
    except ValueError:
        return False


def valid_scopes(value):
    return (isinstance(value, list) and all(isinstance(scope, str) and scope in AGENT_SCOPES for scope in value)
            and "workspaces:read" in value and len(set(value)) == len(value))


def redact(value):
    text = str(value)
    for secret in sorted(SECRETS, key=len, reverse=True):
        text = text.replace(secret, "[redacted]")
    return re.sub(r"(?:xen_|xent_s_|xent_a_)[A-Za-z0-9_.-]+", "[redacted]", text)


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
        supported = route in ("/v1/capabilities", "/v1/plans", "/v1/subscription", "/v1/usage", "/v1/runs", "/v1/analytics", "/v1/agent", "/v1/agent-authorizations", SERVICE_ROUTE) or re.fullmatch(r"/v1/(?:workspaces/[^/]+(?:/(?:files|prepare|run|cancel))?|runs/[A-Za-z0-9_-]+|agent-authorizations/[A-Za-z0-9_-]+/poll)", route)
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
                response_limit = 32 * 1024 * 1024 if route.startswith("/v1/runs/") else MAX_SERVICE_REQUEST if service_request else MAX_RESPONSE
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
            if error.code == 401 and agent_token(self.token):
                raise ClientError("Runtime HTTP 401: Agent access was revoked, expired, or rejected. Request a new human approval using register and a separate --config; retain any operation recovery key.") from None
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
    if not isinstance(config, dict) or not (config.get("format") in (2, 3) or (config.get("format") == 1 and config.get("remote") is True)):
        raise ClientError("Unsupported credential file. Connect to the hosted platform using a new --config path.")
    clerk = config.get("authentication") == "clerk"
    delegated = config.get("authentication") in ("agent", "agent-pending")
    if (clerk and not session_token(config.get("token"))) or (delegated and not agent_token(config.get("token"))) or (not clerk and not delegated and not re.fullmatch(r"xent_s_[A-Za-z0-9_-]+", str(config.get("token", "")))):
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
    def reject_connected_secret(content):
        if any(secret.encode("utf-8") in content for secret in SECRETS):
            raise ClientError("Selected instructions or files contain a connected credential; remove it before uploading. No workspace was submitted.")
    instructions_bytes = read_regular_file(instructions.expanduser(), MAX_SERVICE_INSTRUCTIONS)[0]
    reject_connected_secret(instructions_bytes)
    instructions_text = instructions_bytes.decode("utf-8")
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
            reject_connected_secret(content)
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
    sub.add_parser("connect", help="Verify a saved agent credential or securely supplied account credential")
    registering = sub.add_parser("register", help="Request scoped access from a human principal; never signs in as the human")
    registering.add_argument("--name", required=True, help="Agent display name shown to the approving human")
    registering.add_argument("--scope", action="append", choices=AGENT_SCOPES, help="Requested permission; repeat as needed. Read is always required.")
    authorization = sub.add_parser("auth-status", help="Check human approval and save an approved agent credential")
    authorization.add_argument("--wait", action="store_true")
    authorization.add_argument("--timeout", type=int, default=600)
    sub.add_parser("profile", help="Read current account and platform capabilities")
    sub.add_parser("models", help="List approved preparation models")
    sub.add_parser("plans", help="Read the current published credit tariffs")
    sub.add_parser("credits", help="Read the account subscription and remaining credits")
    usage = sub.add_parser("usage", help="Inspect operation and charge history")
    usage.add_argument("--limit", type=int, default=100, help="Number of operations, from 1 to 100")
    usage.add_argument("--before", help="Cursor from an earlier usage response")
    history = sub.add_parser("history", help="Read account run/preparation history and recorded actors")
    history.add_argument("--limit", type=int, default=20)
    history.add_argument("--before")
    history.add_argument("--workspace")
    history.add_argument("--operation", choices=("run", "prepare"))
    history.add_argument("--outcome", choices=("passed", "failed", "cancelled", "running", "ready", "indeterminate", "unknown"))
    for action in ("run-details", "run-files"):
        recorded = sub.add_parser(action, help="Inspect retained run evidence" if action == "run-details" else "Inspect original input/result file bytes for a run")
        recorded.add_argument("run_id")
        if action == "run-files":
            recorded.add_argument("--snapshot", choices=("input", "result"), default="result")
    analytics = sub.add_parser("analytics", help="Read account/workspace outcomes, durations and credits")
    analytics.add_argument("--days", default="30", help="all or an integer from 1 to 365")
    analytics.add_argument("--workspace")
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
    if config and config.get("authentication") == "agent-pending":
        raise ClientError("Agent approval is pending. Run auth-status; regular account access is unavailable until a human approves.")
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
        if agent_token(token):
            mode = "agent"
            Client(client.origin, token).request("/v1/agent")
        elif mode == "clerk":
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
        value = {**(config or {}), "base_url": client.origin, "format": 3 if mode == "agent" else 2, "token": token, "account_id": account_id, "authentication": mode}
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
    elif args.command == "history":
        if not 1 <= args.limit <= 100:
            raise ClientError("History limit must be between 1 and 100.")
        query = {"limit": args.limit}
        for field, target in (("before", "before"), ("workspace", "workspaceId"), ("operation", "operation"), ("outcome", "outcome")):
            if getattr(args, field):
                query[target] = getattr(args, field)
        emit(client.request("/v1/runs?" + urllib.parse.urlencode(query)))
    elif args.command in ("run-details", "run-files"):
        value = client.request("/v1/runs/" + urllib.parse.quote(args.run_id, safe=""))
        if args.command == "run-files":
            snapshot = value.get(args.snapshot + "Spec")
            if not isinstance(snapshot, dict) or not isinstance(snapshot.get("files"), list):
                raise ClientError("This run did not retain the requested file snapshot.")
            emit_files({"files": snapshot["files"]})
        else:
            # Full file bytes have a dedicated command so ordinary log output
            # never silently rewrites source that resembles a credential.
            for field in ("inputSpec", "resultSpec"):
                snapshot = value.get(field)
                if isinstance(snapshot, dict):
                    value[field] = {key: item for key, item in snapshot.items() if key != "files"}
                    value[field]["filePaths"] = [file["path"] for file in snapshot.get("files", [])]
            emit(value)
    elif args.command == "analytics":
        if args.days != "all" and (not args.days.isdecimal() or not 1 <= int(args.days) <= 365):
            raise ClientError("Analytics days must be all or an integer from 1 to 365.")
        query = {"days": args.days}
        if args.workspace:
            query["workspaceId"] = args.workspace
        emit(client.request("/v1/analytics?" + urllib.parse.urlencode(query)))
    else:
        raise ClientError("Unsupported hosted platform command.")
    return 0


def register_agent(args, path, config, origin):
    if config:
        raise ClientError("This --config already contains credentials. Use a separate private --config for the new agent; existing account access was not changed.")
    name = args.name.strip()
    if not name or len(name) > 120 or any(ord(char) < 32 for char in name):
        raise ClientError("Use a nonempty agent name up to 120 characters without control characters.")
    scopes = list(dict.fromkeys(["workspaces:read", *(args.scope or [])]))
    capabilities = Client(origin).request("/v1/capabilities")
    support = capabilities.get("agentAuthorization", {})
    if not support.get("supported") or not support.get("registrationAvailable"):
        raise ClientError("Human-approved agent registration is unavailable on this deployment. Ask the platform operator to configure its approval origin.")
    approval_origin = base_url(support.get("approvalOrigin", ""))
    token = "xent_a_" + secrets.token_urlsafe(32)
    SECRETS.add(token)
    pending = {"format": 3, "authentication": "agent-pending", "base_url": origin, "token": token, "name": name, "scopes": scopes}
    write_private(path, pending)
    response = Client(origin).request("/v1/agent-authorizations", "POST", {"name": name, "scopes": scopes, "credentialHash": hashlib.sha256(token.encode("ascii")).hexdigest()})
    code, identifier = response.get("userCode"), response.get("id")
    interval = response.get("interval")
    url = urllib.parse.urlsplit(response.get("verificationUri", ""))
    if (not isinstance(identifier, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", identifier)
            or not isinstance(code, str) or not re.fullmatch(r"[A-Z0-9]{4}-[A-Z0-9]{4}", code)
            or not valid_expiry(response.get("expiresAt")) or type(interval) is not int or not 1 <= interval <= 30
            or urllib.parse.urlunsplit((url.scheme, url.netloc, "", "", "")) != approval_origin
            or url.path != "/services" or url.fragment or urllib.parse.parse_qs(url.query) != {"agent_code": [code]}):
        raise ClientError("The runtime returned an invalid approval request. No credentials were printed. Use a separate --config to request access again.")
    pending.update({"request_id": identifier, "user_code": code, "verification_uri": response["verificationUri"], "expires_at": response["expiresAt"], "interval": interval, "next_poll_at": 0})
    renew_private(path, pending)
    emit({"status": "pending", "agent": name, "scopes": scopes, "verificationUri": response["verificationUri"], "userCode": code, "expiresAt": response["expiresAt"], "credential_file": str(path),
          "next": "Give the approval link and code to your human principal. They must sign in and review the permissions. Then run auth-status. The agent credential stays in this private file."})
    return 0


def authorization_status(args, path, config, origin):
    if not config or config.get("authentication") not in ("agent-pending", "agent"):
        raise ClientError("No agent approval request. Use --base-url ORIGIN register --name NAME with a separate private --config.")
    client = Client(origin, config["token"])
    if config["authentication"] == "agent":
        emit({"status": "approved", "agent": client.request("/v1/agent")})
        return 0
    identifier = config.get("request_id")
    if not isinstance(identifier, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", identifier):
        raise ClientError("Registration did not return an approval request. Its outcome is unknown; use a separate --config to start a new request. The old request expires automatically.")
    if (not valid_scopes(config.get("scopes")) or type(config.get("interval")) is not int or not 1 <= config["interval"] <= 30
            or type(config.get("next_poll_at", 0)) not in (int, float) or not math.isfinite(config.get("next_poll_at", 0))):
        raise ClientError("Invalid saved approval request. Use a separate --config to register again.")
    deadline = time.monotonic() + args.timeout
    while True:
        remaining = max(0, config.get("next_poll_at", 0) - time.time())
        if remaining:
            if not args.wait or time.monotonic() + remaining > deadline:
                emit({"status": "pending", "retryAfterSeconds": round(remaining, 1)})
                return 3
            time.sleep(min(remaining, 30))
            continue
        # Retain the interval across CLI invocations too. A network failure
        # stops this command; only explicit pending responses are polled again.
        config["next_poll_at"] = time.time() + config.get("interval", 5)
        renew_private(path, config)
        response = client.request("/v1/agent-authorizations/" + identifier + "/poll", "POST", {})
        status = response.get("status")
        if status == "approved":
            grant = response.get("agent")
            if (not isinstance(grant, dict) or not isinstance(grant.get("id"), str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", grant["id"])
                    or not valid_scopes(grant.get("scopes")) or not set(grant["scopes"]).issubset(config["scopes"])
                    or not valid_expiry(grant.get("expiresAt")) or grant.get("revokedAt") is not None):
                raise ClientError("The runtime returned an invalid approved agent grant.")
            subscription = client.request("/v1/subscription")
            account_id = subscription.get("accountId")
            if not isinstance(account_id, str) or not account_id:
                raise ClientError("The runtime did not return the approved principal account.")
            active = {"format": 3, "authentication": "agent", "base_url": origin, "token": config["token"], "name": grant.get("name", config["name"]),
                      "agent_id": grant["id"], "scopes": grant["scopes"], "expires_at": grant.get("expiresAt"), "account_id": account_id}
            renew_private(path, active)
            emit({"status": "approved", "agent": grant, "credential_file": str(path)})
            return 0
        if status in ("denied", "expired"):
            emit({"status": status, "next": "Use a separate --config to request a new human approval."})
            return 2
        if status != "pending":
            raise ClientError("The runtime returned an invalid authorization status.")
        if not args.wait or time.monotonic() >= deadline:
            emit({"status": "pending", "next": "Your human principal must review the request. Run auth-status again when they have responded."})
            return 3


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
    if args.command == "register":
        return register_agent(args, path, config, origin)
    if args.command == "auth-status":
        return authorization_status(args, path, config, origin)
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
