#!/usr/bin/env python3
"""Xentropy local and optional hosted agent client. Python standard library only."""

import argparse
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
import urllib.error
import urllib.parse
import urllib.request
import warnings

DEFAULT_URL = "http://127.0.0.1:4317"
DEFAULT_CONFIG = Path.home() / ".config" / "xentropy" / "agent.json"
# Connect directly: the public apex origin redirects, and credentials must not.
DEFAULT_HOSTED_URL = "https://www.xentropy.tech"
DEFAULT_HOSTED_CONFIG = Path.home() / ".config" / "xentropy" / "hosted-agent.json"
HOSTED_TIMEOUT = 285
MAX_RESPONSE = 8 * 1024 * 1024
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
    return re.sub(r"xenh?_[A-Za-z0-9_.-]+", "[redacted]", text)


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
        if not path.startswith("/api/") and path != "/builder":
            raise ClientError("Unsupported runtime path.")
        values = {"Accept": "application/json"}
        if self.token:
            values["Authorization"] = "Bearer " + self.token
        if headers:
            values.update(headers)
        data = None if body is None else json.dumps(body).encode("utf-8")
        if data is not None:
            if len(data) > 1024 * 1024:
                raise ClientError("Request exceeds the runtime's 1 MiB limit.")
            values["Content-Type"] = "application/json"
        req = urllib.request.Request(self.origin + path, data=data, headers=values, method=method)
        try:
            with self.opener.open(req, timeout=timeout) as response:
                result = response.read(MAX_RESPONSE + 1)
                if len(result) > MAX_RESPONSE:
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
    prefix = "xenh_" if config.get("hosted", False) else "xen_"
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


def parser():
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("--hosted", action="store_true", help="Use optional private-alpha hosted execution instead of a local runtime")
    result.add_argument("--base-url", default=os.environ.get("XENTROPY_URL"), help="Runtime origin; otherwise saved origin or 127.0.0.1:4317")
    result.add_argument("--config", type=Path, help="Credential path outside the repository; hosted and local defaults are separate")
    sub = result.add_subparsers(dest="command", required=True)
    sub.add_parser("discover", help="Read public runtime discovery")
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
    return result


def hosted_path(route):
    return "/api/hosted?route=" + route


def hosted_main(args, path, config, client):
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


def main(argv=None):
    args = parser().parse_args(argv)
    if getattr(args, "timeout", None) is not None and not 1 <= args.timeout <= 600:
        raise ClientError("Polling timeout must be between 1 and 600 seconds.")
    path = (args.config or (DEFAULT_HOSTED_CONFIG if args.hosted else DEFAULT_CONFIG)).expanduser().absolute()
    config = read_config(path)
    origin = base_url(args.base_url or (config or {}).get("base_url", DEFAULT_HOSTED_URL if args.hosted else DEFAULT_URL))
    if args.command == "discover":
        emit(Client(origin).request(hosted_path("capabilities") if args.hosted else "/api/register"))
        return 0
    if config and config.get("hosted", False) != args.hosted:
        raise ClientError("Saved credential belongs to a different execution mode. Use a separate --config file and the matching --hosted setting.")
    if config and config["base_url"] != origin:
        raise ClientError("Saved credential belongs to a different runtime. Use a separate --config file.")
    client = Client(origin, (config or {}).get("token"))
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
