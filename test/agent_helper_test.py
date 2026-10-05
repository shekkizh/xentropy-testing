"""Agent helper contract tests; all HTTP is mocked, no hosted spending."""
import contextlib
import base64
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("xentropy_agent", ROOT / "skills/xentropy-workflows/scripts/xentropy_agent.py")
agent = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(agent)


class AgentHelperTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.config = self.root / "credentials.json"
        self.workspace = self.root / "workspace.json"
        self.workspace.write_text(json.dumps({"format": "xentropy-workspace", "version": 1, "components": [], "workflow": {"name": "Chosen flow", "steps": []}}))
        self.token = "xenh_test-identity.test-signature"
        self.invite = "private-alpha-invitation-test-secret"
        self.stdout = io.StringIO()
        self.calls = []
        agent.SECRETS.clear()

    def saved_hosted(self, **changes):
        value = {"id": "agent-1", "name": "test-agent", "expires": int(time.time() * 1000) + 86400000,
                 "token": self.token, "scope": "hosted:run models:read", "base_url": "https://xentropy-tech.vercel.app", "hosted": True, **changes}
        agent.write_private(self.config, value)
        return value

    def invoke(self, *args, hosted=True):
        with contextlib.redirect_stdout(self.stdout), contextlib.redirect_stderr(io.StringIO()):
            return agent.main((["--hosted"] if hosted else []) + ["--config", str(self.config), *args])

    def saved_local(self):
        agent.write_private(self.config, {"name": "test-agent", "token": "xen_local-credential", "base_url": "http://127.0.0.1:4317"})

    def test_disabled_hosting_does_not_collect_invitation(self):
        def request(client, path, *args, **kwargs):
            self.calls.append(path)
            return {"available": False, "reason": "Hosted execution is not enabled."}
        with patch.object(agent.Client, "request", request), patch.object(agent.getpass, "getpass") as prompt, patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(agent.ClientError, "not enabled"):
                self.invoke("register", "--name", "test-agent")
        prompt.assert_not_called()
        self.assertEqual(self.calls, ["/api/hosted?route=capabilities"])
        self.assertFalse(self.config.exists())

    def test_hosted_registration_keeps_invitation_out_of_output_and_storage(self):
        def request(client, path, method="GET", body=None, headers=None, **kwargs):
            self.calls.append((path, method, body, headers))
            if path.endswith("capabilities"):
                return {"available": True}
            self.assertEqual(headers, {"x-xentropy-invite": self.invite})
            self.assertEqual(body, {"name": "test-agent"})
            return {"id": "agent-1", "name": "test-agent", "token": self.token,
                    "expires": int(time.time() * 1000) + 604800000, "scope": "hosted:run models:read"}
        with patch.object(agent.Client, "request", request), patch.dict(os.environ, {"XENTROPY_HOSTED_INVITE": self.invite}):
            self.assertEqual(self.invoke("register", "--name", "test-agent"), 0)
        config = json.loads(self.config.read_text())
        self.assertEqual(config["token"], self.token)
        self.assertEqual(config["base_url"], "https://www.xentropy.tech")
        self.assertTrue(config["hosted"])
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertNotIn(self.invite, self.config.read_text())
        self.assertNotIn(self.token, self.stdout.getvalue())
        self.assertNotIn(self.invite, self.stdout.getvalue())
        self.assertNotIn(self.token, self.workspace.read_text())
        self.assertEqual(agent.redact(self.invite + " " + self.token), "[redacted] [redacted]")

    def test_hosted_run_sends_complete_bundle_and_selected_model_once(self):
        self.saved_hosted()
        def request(client, path, method="GET", body=None, timeout=30, **kwargs):
            self.calls.append(path)
            self.assertEqual(path, "/api/hosted?route=run")
            self.assertEqual(method, "POST")
            self.assertEqual(client.token, self.token)
            self.assertEqual(body, {"workspace": json.loads(self.workspace.read_text()), "model": "user-selected-model"})
            self.assertGreaterEqual(timeout, 270)
            self.assertLess(timeout, 300)
            return {"id": "run-1", "state": "passed", "model": body["model"], "steps": {}}
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("run", "--workspace", str(self.workspace), "--model", "user-selected-model", "--wait"), 0)
        self.assertEqual(self.calls, ["/api/hosted?route=run"])
        self.assertEqual(json.loads(self.stdout.getvalue())["state"], "passed")
        self.assertNotIn(self.token, self.stdout.getvalue())

    def test_hosted_timeout_is_never_retried(self):
        self.saved_hosted()
        def request(client, path, *args, **kwargs):
            self.calls.append(path)
            raise agent.ClientError("Transport timed out; outcome unknown.")
        with patch.object(agent.Client, "request", request):
            with self.assertRaisesRegex(agent.ClientError, "outcome unknown"):
                self.invoke("run", "--workspace", str(self.workspace), "--model", "chosen-model")
        self.assertEqual(self.calls, ["/api/hosted?route=run"])

    def test_origin_mode_and_stateless_commands_fail_without_requests(self):
        self.saved_hosted()
        with patch.object(agent.Client, "request") as request:
            with self.assertRaisesRegex(agent.ClientError, "different execution mode"):
                self.invoke("models", hosted=False)
            with self.assertRaisesRegex(agent.ClientError, "different runtime"):
                self.invoke("--base-url", "https://other.example", "models")
            for command in [("import", str(self.workspace)), ("export", "--output", str(self.root / "out.json")), ("status", "run-1")]:
                with self.assertRaisesRegex(agent.ClientError, "stateless"):
                    self.invoke(*command)
        request.assert_not_called()

    def test_domain_change_preserves_saved_origin_and_rejects_token_migration(self):
        saved = self.saved_hosted()
        def request(client, path, *args, **kwargs):
            self.assertEqual(client.origin, saved["base_url"])
            self.assertEqual(client.token, self.token)
            self.calls.append(path)
            return {"models": []}
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("models"), 0)
        self.assertEqual(self.calls, ["/api/hosted?route=models"])
        with patch.object(agent.Client, "request") as request:
            with self.assertRaisesRegex(agent.ClientError, "different runtime"):
                self.invoke("--base-url", agent.DEFAULT_HOSTED_URL, "models")
        request.assert_not_called()
        self.assertEqual(json.loads(self.config.read_text()), saved)

    def test_hosted_profile_is_explicit_saved_metadata_and_failed_run_exits_two(self):
        self.saved_hosted()
        def request(client, path, *args, **kwargs):
            self.calls.append(path)
            return {"available": True} if path.endswith("capabilities") else {"id": "failed-1", "state": "failed", "steps": {}}
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("profile"), 0)
            self.assertEqual(json.loads(self.stdout.getvalue())["identity_source"], "saved-registration")
            self.stdout.seek(0); self.stdout.truncate()
            self.assertEqual(self.invoke("run", "--workspace", str(self.workspace), "--model", "chosen-model"), 2)
        self.assertEqual(self.calls, ["/api/hosted?route=capabilities", "/api/hosted?route=run"])

    def test_local_cookie_bootstrap_and_run_remain_compatible(self):
        local_token = "xen_local-test-credential"
        def request(client, path, method="GET", body=None, headers=None, **kwargs):
            self.calls.append(path)
            if path == "/builder":
                return b"builder"
            if path == "/api/bootstrap":
                return {"csrf": "test-csrf"}
            if path == "/api/register":
                self.assertEqual(headers, {"x-xentropy-csrf": "test-csrf"})
                return {"id": "local-agent", "name": "test-agent", "token": local_token, "scope": "workspace:read workspace:write runs:execute"}
            self.assertEqual(client.token, local_token)
            self.assertEqual(body, {"model": "codex-default"})
            return {"id": "local-run", "state": "passed", "steps": {}}
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("register", "--name", "test-agent", hosted=False), 0)
            self.assertEqual(self.invoke("run", "--model", "codex-default", "--wait", hosted=False), 0)
        self.assertEqual(self.calls, ["/builder", "/api/bootstrap", "/api/register", "/api/runs"])
        self.assertNotIn(local_token, self.stdout.getvalue())

    def test_local_test_bench_uses_shared_routes_and_case_selection(self):
        agent.write_private(self.config, {"name": "test-agent", "token": "xen_local-credential", "base_url": "http://127.0.0.1:4317"})
        cases = self.root / "cases.json"
        value = [{"id": "normal", "name": "Normal", "steps": {}}]
        cases.write_text(json.dumps(value))
        def request(client, path, method="GET", body=None, **kwargs):
            self.calls.append((path, method, body))
            if path == "/api/test-cases":
                return value
            if path.endswith("cancel"):
                return {"cancelled": True}
            return {"id": "suite-1", "state": "failed", "cases": []}
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("cases", hosted=False), 0)
            self.assertEqual(self.invoke("save-cases", str(cases), hosted=False), 0)
            self.assertEqual(self.invoke("run-tests", "--case", "normal", "--model", "chosen-model", "--wait", hosted=False), 2)
            self.assertEqual(self.invoke("test-status", "suite-1", "--wait", hosted=False), 2)
            self.assertEqual(self.invoke("cancel-tests", hosted=False), 0)
        self.assertEqual(self.calls, [
            ("/api/test-cases", "GET", None), ("/api/test-cases", "PUT", value),
            ("/api/test-runs", "POST", {"model": "chosen-model", "caseIds": ["normal"]}),
            ("/api/test-runs/suite-1", "GET", None), ("/api/test-runs/cancel", "POST", {})])

    def test_native_intake_preserves_nested_documents_code_and_binary_bytes(self):
        self.saved_local()
        context = self.root / "context"
        (context / "docs").mkdir(parents=True)
        (context / "fixtures").mkdir()
        instructions = self.root / "instructions.md"
        instructions.write_text("Simulate the RPC service; preserve CBOR on the wire.\n", encoding="utf-8")
        originals = {"docs/spec.md": "# Service\nAccept café and return native bytes.\n".encode(),
                     "client.py": b"# Existing protocol client\nprint('CBOR')\n",
                     "fixtures/request.cbor": b"\xa1\x65value\x42\x00\xff",
                     "fixtures/bom.txt": b"\xef\xbb\xbfsource with BOM\r\n"}
        for name, content in originals.items():
            (context / name).write_bytes(content)
        for directory in (".git", "node_modules", ".aws"):
            (context / directory).mkdir()
            (context / directory / "private").write_text("do not upload")
        for filename in (".env", ".env.production", "credentials.json", "server.key"):
            (context / filename).write_text("do not upload")

        def request(client, path, method="GET", body=None, **kwargs):
            self.calls.append(path)
            self.assertEqual((path, method), ("/api/service-workspaces", "POST"))
            self.assertEqual(body["name"], "Native RPC")
            self.assertEqual(body["instructions"], instructions.read_text())
            self.assertEqual(body["command"], ["python3", "client.py", "--verbose"])
            self.assertEqual({item["path"]: base64.b64decode(item["content"], validate=True) for item in body["files"]}, originals)
            self.assertTrue(all(item["encoding"] == "base64" for item in body["files"]))
            return {"id": "service-1", "state": "draft"}

        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("service-create", "--name", "Native RPC", "--instructions", str(instructions),
                                         "--directory", str(context), "--command", "python3", "client.py", "--verbose", hosted=False), 0)
        self.assertEqual(self.calls, ["/api/service-workspaces"])

    def test_native_intake_rejects_symlinks_and_portable_path_collisions(self):
        context = self.root / "context"
        context.mkdir()
        instructions = self.root / "instructions.md"
        instructions.write_text("Use the original client.")
        original = context / "README.md"
        original.write_bytes(b"original")
        link = context / "linked.md"
        link.symlink_to(original)
        with self.assertRaisesRegex(agent.ClientError, "Symbolic links"):
            agent.service_intake("Test", instructions, context)
        link.unlink()
        link.symlink_to(context, target_is_directory=True)
        with self.assertRaisesRegex(agent.ClientError, "Symbolic links"):
            agent.service_intake("Test", instructions, context)
        link.unlink()
        instruction_link = self.root / "linked-instructions.md"
        instruction_link.symlink_to(instructions)
        with self.assertRaisesRegex(agent.ClientError, "Symbolic links"):
            agent.service_intake("Test", instruction_link, context)
        # Exercise the portable collision rule even on case-insensitive hosts.
        with patch.object(agent.os, "walk", return_value=[(str(context), [], ["README.md", "readme.md"])]):
            with self.assertRaisesRegex(agent.ClientError, "paths collide"):
                agent.service_intake("Test", instructions, context)

    def test_native_intake_keeps_executable_flag_for_an_existing_direct_command(self):
        context = self.root / "context"
        (context / "tests").mkdir(parents=True)
        instructions = self.root / "instructions.md"
        instructions.write_text("Run the existing executable test unchanged.")
        script = context / "tests/e2e.sh"
        script.write_bytes(b"#!/bin/sh\nprintf 'native test passed\\n'\n")
        script.chmod(0o750)
        (context / "notes.md").write_text("Ordinary documentation")
        body = agent.service_intake("Direct test", instructions, context, ["./tests/e2e.sh"])
        files = {file["path"]: file for file in body["files"]}
        self.assertEqual(body["command"], ["./tests/e2e.sh"])
        self.assertIs(files["tests/e2e.sh"]["executable"], True)
        self.assertNotIn("executable", files["notes.md"])
        self.assertEqual(base64.b64decode(files["tests/e2e.sh"]["content"]), script.read_bytes())

    def test_native_intake_bounds_decoded_bytes_file_count_and_instructions(self):
        context = self.root / "context"
        context.mkdir()
        instructions = self.root / "instructions.md"
        instructions.write_text("Run tests")
        (context / "first.bin").write_bytes(b"123456")
        (context / "second.bin").write_bytes(b"123456")
        with patch.object(agent, "MAX_SERVICE_FILES", 10):
            with self.assertRaisesRegex(agent.ClientError, "size limit"):
                agent.service_intake("Test", instructions, context)
        with patch.object(agent, "MAX_SERVICE_FILE_COUNT", 1):
            with self.assertRaisesRegex(agent.ClientError, "exceeds 1 files"):
                agent.service_intake("Test", instructions, context)
        with patch.object(agent, "MAX_SERVICE_INSTRUCTIONS", 4):
            with self.assertRaisesRegex(agent.ClientError, "size limit"):
                agent.service_intake("Test", instructions, context)
        with self.assertRaisesRegex(agent.ClientError, "needs an executable"):
            agent.service_intake("Test", instructions, context, [])

    def test_native_service_routes_preparation_polling_failure_and_archive(self):
        self.saved_local()
        archive = {"name": "Native service", "instructions": "Run client", "command": ["sh", "run.sh"],
                   "files": [{"path": "request.cbor", "content": "oWUAAA==", "encoding": "base64"}]}
        output = self.root / "service-export.json"

        def request(client, path, method="GET", body=None, **kwargs):
            self.calls.append((path, method, body))
            if path == "/api/service-workspaces":
                return []
            if path.endswith("/prepare"):
                return {"id": "service-1", "state": "preparing"}
            if path.endswith("/run"):
                return {"id": "service-1", "state": "failed", "output": "RPC assertion failed", "error": "exit 1"}
            if path.endswith("/cancel"):
                return {"id": "service-1", "state": "cancelled"}
            if path.endswith("/export"):
                return archive
            return {"id": "service-1", "state": "ready"}

        with patch.object(agent.Client, "request", request), patch.object(agent.time, "sleep"):
            self.assertEqual(self.invoke("service-list", hosted=False), 0)
            self.assertEqual(self.invoke("service-prepare", "service-1", "--model", "selected-model", "--wait", hosted=False), 0)
            self.assertEqual(self.invoke("service-run", "service-1", "--wait", hosted=False), 2)
            self.assertEqual(self.invoke("service-status", "id/with slash", hosted=False), 0)
            self.assertEqual(self.invoke("service-cancel", "service-1", hosted=False), 0)
            self.assertEqual(self.invoke("service-export", "service-1", "--output", str(output), hosted=False), 0)
        self.assertEqual(json.loads(output.read_text()), archive)
        self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o600)
        self.assertEqual(self.calls, [
            ("/api/service-workspaces", "GET", None),
            ("/api/service-workspaces/service-1/prepare", "POST", {"model": "selected-model"}),
            ("/api/service-workspaces/service-1", "GET", None),
            ("/api/service-workspaces/service-1/run", "POST", {}),
            ("/api/service-workspaces/id%2Fwith%20slash", "GET", None),
            ("/api/service-workspaces/service-1/cancel", "POST", {}),
            ("/api/service-workspaces/service-1/export", "GET", None)])

    def test_native_polling_timeout_retains_active_workspace(self):
        self.saved_local()
        active = {"id": "service-1", "state": "running", "output": "waiting for client"}
        with patch.object(agent.Client, "request", return_value=active) as request, patch.object(agent.time, "monotonic", side_effect=[0, 2]):
            self.assertEqual(self.invoke("service-status", "service-1", "--wait", "--timeout", "1", hosted=False), 3)
        self.assertEqual(json.loads(self.stdout.getvalue())["workspace"], active)
        request.assert_called_once_with("/api/service-workspaces/service-1")

    def test_native_run_transport_error_is_not_retried(self):
        self.saved_local()
        with patch.object(agent.Client, "request", side_effect=agent.ClientError("Outcome unknown")) as request:
            with self.assertRaisesRegex(agent.ClientError, "Outcome unknown"):
                self.invoke("service-run", "service-1", "--wait", hosted=False)
        request.assert_called_once_with("/api/service-workspaces/service-1/run", "POST", {})

    def test_native_commands_are_rejected_by_hosted_before_intake_or_http(self):
        self.saved_hosted()
        commands = [("service-list",), ("service-create", "--name", "Test", "--instructions", "absent.md", "--directory", "absent"),
                    ("service-prepare", "service-1"), ("service-run", "service-1"), ("service-status", "service-1"),
                    ("service-cancel", "service-1"), ("service-export", "service-1", "--output", str(self.root / "out.json"))]
        with patch.object(agent.Client, "request") as request:
            for command in commands:
                with self.assertRaisesRegex(agent.ClientError, "require a local runtime"):
                    self.invoke(*command)
        request.assert_not_called()

    def test_only_native_management_requests_allow_more_than_one_mib(self):
        client = agent.Client("http://127.0.0.1:4317")
        body = {"files": "x" * (1024 * 1024)}
        with patch.object(client.opener, "open", return_value=io.BytesIO(b'{"state":"draft"}')) as request:
            self.assertEqual(client.request("/api/service-workspaces", "POST", body), {"state": "draft"})
        request.assert_called_once()
        with patch.object(client.opener, "open") as request:
            with self.assertRaisesRegex(agent.ClientError, "1 MiB"):
                client.request("/api/workspaces/import", "POST", body)
            with self.assertRaisesRegex(agent.ClientError, "16 MiB"):
                client.request("/api/service-workspaces", "POST", {"files": "x" * (16 * 1024 * 1024)})
        request.assert_not_called()

    def test_managed_connect_verifies_account_and_stores_origin_bound_private_key(self):
        token = "xent_s_managed-secret"
        def request(client, path, *args, **kwargs):
            self.calls.append((path, client.token))
            if path == "/v1/capabilities":
                return {"serviceWorkspaces": {"available": True}}
            self.assertEqual(path, "/v1/subscription")
            self.assertEqual(client.token, token)
            return {"accountId": "account-1"}
        with patch.object(agent.Client, "request", request), patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": token}):
            self.assertEqual(self.invoke("--service", "--base-url", "https://runtime.example.com", "connect", hosted=False), 0)
        config = agent.read_config(self.config)
        self.assertEqual(config["token"], token)
        self.assertEqual(config["base_url"], "https://runtime.example.com")
        self.assertIs(config["service"], True)
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertNotIn(token, self.stdout.getvalue())
        self.assertEqual(agent.redact(token), "[redacted]")
        with patch.object(agent.Client, "request") as request:
            with self.assertRaisesRegex(agent.ClientError, "different execution mode"):
                self.invoke("service-list", hosted=False)
            with self.assertRaisesRegex(agent.ClientError, "different runtime"):
                self.invoke("--service", "--base-url", "https://another.example.com", "service-list", hosted=False)
        request.assert_not_called()

    def test_managed_run_waits_for_terminal_evidence_and_sends_one_recoverable_key(self):
        agent.write_private(self.config, {"service": True, "token": "xent_s_managed-secret", "base_url": "https://runtime.example.com"})
        def request(client, path, method="GET", body=None, headers=None, timeout=None):
            self.calls.append(path)
            self.assertEqual(path, "/v1/workspaces/native-1/run")
            self.assertEqual(method, "POST")
            self.assertEqual(body, {})
            self.assertEqual(headers, {"Idempotency-Key": "repeat-this-operation"})
            self.assertEqual(timeout, agent.HOSTED_TIMEOUT)
            return {"callId": "call-1", "replayed": True, "record": {"id": "native-1", "state": "failed", "output": "Assertion failed"}}
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("--service", "service-run", "native-1", "--idempotency-key", "repeat-this-operation", hosted=False), 2)
        self.assertEqual(self.calls, ["/v1/workspaces/native-1/run"])
        self.assertTrue(json.loads(self.stdout.getvalue())["replayed"])

    def test_managed_connect_replaces_a_rotated_key_only_after_same_account_authentication(self):
        old_token, new_token = "xent_s_revoked-key", "xent_s_replacement-key"
        agent.write_private(self.config, {"service": True, "token": old_token, "base_url": "https://runtime.example.com", "account_id": "account-1"})
        def request(client, path, *args, **kwargs):
            self.calls.append((path, client.token))
            self.assertEqual(path, "/v1/subscription")
            self.assertEqual(client.token, new_token)
            return {"accountId": "account-1"}
        with patch.object(agent.Client, "request", request), patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": new_token}):
            self.assertEqual(self.invoke("--service", "connect", hosted=False), 0)
        self.assertEqual(self.calls, [("/v1/subscription", new_token)])
        saved = agent.read_config(self.config)
        self.assertEqual(saved["token"], new_token)
        self.assertEqual(saved["account_id"], "account-1")
        self.assertEqual(saved["base_url"], "https://runtime.example.com")
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertNotIn(old_token, self.stdout.getvalue())
        self.assertNotIn(new_token, self.stdout.getvalue())

    def test_managed_reconnect_rejects_another_account_or_origin_without_overwriting(self):
        agent.write_private(self.config, {"service": True, "token": "xent_s_saved-key", "base_url": "https://runtime.example.com", "account_id": "account-1"})
        original = self.config.read_bytes()
        with patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": "xent_s_other-key"}):
            with patch.object(agent.Client, "request", return_value={"accountId": "account-2"}) as request:
                with self.assertRaisesRegex(agent.ClientError, "different or unverified account"):
                    self.invoke("--service", "connect", hosted=False)
            request.assert_called_once_with("/v1/subscription")
            self.assertEqual(self.config.read_bytes(), original)
            with patch.object(agent.Client, "request") as request:
                with self.assertRaisesRegex(agent.ClientError, "different runtime"):
                    self.invoke("--service", "--base-url", "https://another.example.com", "connect", hosted=False)
            request.assert_not_called()
            self.assertEqual(self.config.read_bytes(), original)

    def test_managed_reconnect_without_new_key_reuses_valid_key_or_explains_revocation_recovery(self):
        agent.write_private(self.config, {"service": True, "token": "xent_s_saved-key", "base_url": "https://runtime.example.com", "account_id": "account-1"})
        original = self.config.read_bytes()
        with patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": ""}), patch.object(agent.getpass, "getpass") as prompt:
            with patch.object(agent.Client, "request", return_value={"accountId": "account-1"}) as request:
                self.assertEqual(self.invoke("--service", "connect", hosted=False), 0)
            request.assert_called_once_with("/v1/subscription")
            with patch.object(agent.Client, "request", side_effect=agent.ClientError("Runtime HTTP 401: Credential rejected.")):
                with self.assertRaisesRegex(agent.ClientError, "XENTROPY_SERVICE_TOKEN securely.*connect again"):
                    self.invoke("--service", "connect", hosted=False)
            prompt.assert_not_called()
        self.assertEqual(self.config.read_bytes(), original)

    def test_managed_unknown_outcome_never_automatically_retries(self):
        agent.write_private(self.config, {"service": True, "token": "xent_s_managed-secret", "base_url": "https://runtime.example.com"})
        with patch.object(agent.Client, "request", side_effect=agent.ClientError("Outcome unknown")) as request:
            with self.assertRaisesRegex(agent.ClientError, "Outcome unknown"):
                self.invoke("--service", "service-prepare", "native-1", "--model", "operator-model", "--idempotency-key", "known-prepare-key", hosted=False)
        request.assert_called_once_with("/v1/workspaces/native-1/prepare", "POST", {"model": "operator-model"}, {"Idempotency-Key": "known-prepare-key"}, timeout=agent.HOSTED_TIMEOUT)

    def test_managed_upload_preserves_native_bytes_and_allows_larger_control_envelope(self):
        client = agent.Client("https://runtime.example.com", "xent_s_managed-secret")
        native = b"\xa2\x00\xff\x80" * (300 * 1024)
        body = {"files": [{"path": "fixture.cbor", "encoding": "base64", "content": base64.b64encode(native).decode("ascii")}]}
        with patch.object(client.opener, "open", return_value=io.BytesIO(b'{"state":"draft"}')) as request:
            client.request("/v1/workspaces", "POST", body)
        sent = request.call_args.args[0]
        self.assertEqual(base64.b64decode(json.loads(sent.data)["files"][0]["content"]), native)
        self.assertEqual(sent.headers["Authorization"], "Bearer xent_s_managed-secret")
        with patch.object(client.opener, "open") as request:
            with self.assertRaisesRegex(agent.ClientError, "Unsupported runtime path"):
                client.request("/v1/accounts")
        request.assert_not_called()


if __name__ == "__main__":
    unittest.main()
