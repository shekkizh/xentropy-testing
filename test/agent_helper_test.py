"""Agent helper contract tests; all HTTP is mocked, no hosted spending."""
import contextlib
import base64
import hashlib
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
        self.stdout = io.StringIO()
        self.calls = []
        agent.SECRETS.clear()


    def invoke(self, *args):
        with contextlib.redirect_stdout(self.stdout), contextlib.redirect_stderr(io.StringIO()):
            return agent.main(["--config", str(self.config), *args])

    def saved_hosted(self):
        agent.write_private(self.config, {"token": "xent_s_test-credential", "base_url": "https://runtime.example.com", "format": 2, "account_id": "account-1", "authentication": "service"})

    def enroll(self, response=None):
        approval = {"id": "request-1", "userCode": "ABCD-EFGH", "expiresAt": "2099-10-08T17:00:00.000Z", "interval": 5,
                    "verificationUri": "https://xentropy.tech/services?agent_code=ABCD-EFGH", "status": "pending"}
        if response:
            approval.update(response)
        def request(client, path, method="GET", body=None, **kwargs):
            self.calls.append((path, method, body, client.token))
            if path == "/v1/capabilities":
                return {"agentAuthorization": {"supported": True, "registrationAvailable": True, "approvalOrigin": "https://xentropy.tech"}}
            self.assertEqual((path, method, client.token), ("/v1/agent-authorizations", "POST", None))
            saved = agent.read_config(self.config)
            self.assertTrue(agent.agent_token(saved["token"]))
            self.assertEqual(body["credentialHash"], hashlib.sha256(saved["token"].encode()).hexdigest())
            self.assertEqual(set(body), {"name", "scopes", "credentialHash"})
            return approval
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("--base-url", "https://runtime.example.com", "register", "--name", "workflow-agent", "--scope", "workspaces:run"), 0)
        return agent.read_config(self.config)

    def test_agent_registration_sends_only_hash_and_preserves_private_possession(self):
        saved = self.enroll()
        self.assertEqual(saved["authentication"], "agent-pending")
        self.assertEqual(saved["scopes"], ["workspaces:read", "workspaces:run"])
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertNotIn(saved["token"], self.stdout.getvalue())
        self.assertIn("ABCD-EFGH", self.stdout.getvalue())
        with patch.object(agent.Client, "request") as request:
            with self.assertRaisesRegex(agent.ClientError, "approval is pending"):
                self.invoke("list")
        request.assert_not_called()

    def test_registration_does_not_replace_existing_account_credentials(self):
        self.saved_hosted()
        original = self.config.read_bytes()
        with patch.object(agent.Client, "request") as request:
            with self.assertRaisesRegex(agent.ClientError, "separate private --config"):
                self.invoke("register", "--name", "new-agent")
        request.assert_not_called()
        self.assertEqual(self.config.read_bytes(), original)

    def test_registration_rejects_cross_origin_and_secret_bearing_approval_urls(self):
        for uri in ("https://evil.example/services?agent_code=ABCD-EFGH", "https://xentropy.tech/services?agent_code=WRONG-CODE", "https://secret@xentropy.tech/services?agent_code=ABCD-EFGH", "https://xentropy.tech/services?agent_code=ABCD-EFGH#secret"):
            with self.subTest(uri=uri), self.assertRaisesRegex(agent.ClientError, "invalid approval request"):
                self.enroll({"verificationUri": uri})
            self.assertNotIn(agent.read_config(self.config)["token"], self.stdout.getvalue())
            self.config.unlink()

    def test_agent_approval_validates_scopes_and_binds_to_verified_account(self):
        pending = self.enroll()
        approved = {"id": "agent-1", "name": "workflow-agent", "scopes": ["workspaces:read"], "expiresAt": "2099-10-09T17:00:00.000Z", "revokedAt": None}
        with patch.object(agent.Client, "request", side_effect=[{"status": "approved", "agent": approved}, {"accountId": "principal-1"}]) as request:
            self.assertEqual(self.invoke("auth-status"), 0)
        self.assertEqual(request.call_args_list[0].args, ("/v1/agent-authorizations/request-1/poll", "POST", {}))
        self.assertEqual(request.call_args_list[1].args, ("/v1/subscription",))
        saved = agent.read_config(self.config)
        self.assertEqual((saved["authentication"], saved["account_id"], saved["agent_id"]), ("agent", "principal-1", "agent-1"))
        self.assertEqual(saved["token"], pending["token"])
        self.assertNotIn(saved["token"], self.stdout.getvalue())
        with patch.object(agent.Client, "request", return_value=approved) as request:
            self.assertEqual(self.invoke("auth-status"), 0)
        request.assert_called_once_with("/v1/agent")

    def test_agent_approval_rejects_escalated_malformed_or_revoked_grants(self):
        self.enroll()
        original = agent.read_config(self.config)
        for scopes, revoked in ((["workspaces:read", "workspaces:prepare"], None), ([{}], None), (["workspaces:read", "workspaces:read"], None), (["workspaces:read"], "2099-10-08T17:00:00.000Z")):
            agent.renew_private(self.config, original)
            grant = {"id": "agent-1", "scopes": scopes, "expiresAt": "2099-10-09T17:00:00.000Z", "revokedAt": revoked}
            with self.subTest(scopes=scopes, revoked=revoked), patch.object(agent.Client, "request", return_value={"status": "approved", "agent": grant}) as request:
                with self.assertRaisesRegex(agent.ClientError, "invalid approved agent grant"):
                    self.invoke("auth-status")
                self.assertEqual(request.call_count, 1)
                self.assertEqual(agent.read_config(self.config)["authentication"], "agent-pending")

    def test_agent_polling_retains_interval_and_does_not_retry_transport_errors(self):
        self.enroll()
        with patch.object(agent.Client, "request", return_value={"status": "pending"}) as request:
            self.assertEqual(self.invoke("auth-status"), 3)
            self.assertEqual(self.invoke("auth-status"), 3)
        self.assertEqual(request.call_count, 1)
        saved = agent.read_config(self.config)
        saved["next_poll_at"] = 0
        agent.renew_private(self.config, saved)
        with patch.object(agent.Client, "request", side_effect=agent.ClientError("Outcome unknown")) as request:
            with self.assertRaisesRegex(agent.ClientError, "Outcome unknown"):
                self.invoke("auth-status", "--wait")
        self.assertEqual(request.call_count, 1)

    def test_agent_denial_and_expiry_are_terminal_without_account_access(self):
        self.enroll()
        original = agent.read_config(self.config)
        for status in ("denied", "expired"):
            agent.renew_private(self.config, original)
            with patch.object(agent.Client, "request", return_value={"status": status}) as request:
                self.assertEqual(self.invoke("auth-status", "--wait"), 2)
            self.assertEqual(request.call_count, 1)
            self.assertEqual(agent.read_config(self.config)["authentication"], "agent-pending")

    def test_agent_credential_import_verifies_active_grant_then_principal(self):
        token = "xent_a_" + "A" * 43
        with patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": token}), patch.object(agent.Client, "request", side_effect=[{"authentication": {"mode": "clerk"}, "serviceWorkspaces": {"available": True}}, {"id": "agent-1"}, {"accountId": "principal-1"}]) as request:
            self.assertEqual(self.invoke("--base-url", "https://runtime.example.com", "connect"), 0)
        self.assertEqual([call.args[0] for call in request.call_args_list], ["/v1/capabilities", "/v1/agent", "/v1/subscription"])
        self.assertEqual(agent.read_config(self.config)["authentication"], "agent")
        self.assertNotIn(token, self.stdout.getvalue())

    def test_history_analytics_filters_and_immutable_run_file_bytes(self):
        self.saved_hosted()
        def request(client, path, *args, **kwargs):
            self.calls.append(path)
            if path.startswith("/v1/runs/"):
                return {"id": "run-1", "inputSpec": {"files": [{"path": "fixture.bin", "content": "/wA=", "encoding": "base64"}]}, "resultSpec": {"files": [{"path": "result.mjs", "content": "synthetic=xent_a_example", "encoding": "utf8"}]}}
            return {}
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("history", "--workspace", "id/1", "--operation", "run", "--outcome", "failed"), 0)
            self.assertEqual(self.invoke("analytics", "--days", "all", "--workspace", "id/1"), 0)
            self.assertEqual(self.invoke("run-files", "run-1", "--snapshot", "input"), 0)
        self.assertEqual(self.calls[:2], ["/v1/runs?limit=20&workspaceId=id%2F1&operation=run&outcome=failed", "/v1/analytics?days=all&workspaceId=id%2F1"])
        self.assertIn('"content": "/wA="', self.stdout.getvalue())
        self.stdout = io.StringIO()
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("run-files", "run-1"), 0)
        self.assertIn("synthetic=xent_a_example", self.stdout.getvalue())
        self.stdout = io.StringIO()
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("run-details", "run-1"), 0)
        self.assertNotIn('"content"', self.stdout.getvalue())
        self.assertIn("filePaths", self.stdout.getvalue())

    def test_missing_endpoint_fails_without_contacting_local_runtime(self):
        with patch.dict(os.environ, {"XENTROPY_SERVICE_URL": "", "XENTROPY_URL": "http://127.0.0.1:4317"}), patch.object(agent.Client, "request") as request:
            with self.assertRaisesRegex(agent.ClientError, "--base-url or XENTROPY_SERVICE_URL"):
                self.invoke("discover")
        request.assert_not_called()

    def test_explicit_endpoint_environment_and_public_tariffs(self):
        def request(client, path, *args, **kwargs):
            self.calls.append((client.origin, path, client.token))
            return {"available": True}
        with patch.dict(os.environ, {"XENTROPY_SERVICE_URL": "https://runtime.example.com"}), patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("discover"), 0)
            self.assertEqual(self.invoke("plans"), 0)
            self.assertEqual(self.invoke("--base-url", "https://another.example.com", "discover"), 0)
        self.assertEqual(self.calls, [("https://runtime.example.com", "/v1/capabilities", None), ("https://runtime.example.com", "/v1/plans", None), ("https://another.example.com", "/v1/capabilities", None)])

    def test_retired_commands_and_flags_are_rejected(self):
        for args in (("--remote", "list"), ("export", "workspace", "--output", "workspace.json"), ("create", "--name", "test", "--instructions", "task.md", "--directory", ".", "--context", "path")):
            with self.subTest(args=args), self.assertRaises(SystemExit) as raised:
                self.invoke(*args)
            self.assertEqual(raised.exception.code, 2)

    def test_old_local_credentials_cannot_be_reused(self):
        agent.write_private(self.config, {"name": "test-agent", "token": "xen_local-credential", "base_url": "http://127.0.0.1:4317", "format": 1, "remote": False})
        with patch.object(agent.Client, "request") as request:
            with self.assertRaisesRegex(agent.ClientError, "Connect to the hosted platform"):
                self.invoke("list")
        request.assert_not_called()

    def test_create_uploads_selected_files_without_path_references(self):
        self.saved_hosted()
        context = self.root / "context"
        context.mkdir()
        (context / "fixture.cbor").write_bytes(b"\xff\x00native")
        (context / ".env").write_text("SECRET=private")
        instructions = self.root / "instructions.md"
        instructions.write_text("Run the original test client.")
        def request(client, path, method="GET", body=None, **kwargs):
            self.assertEqual((path, method), ("/v1/workspaces", "POST"))
            self.assertNotIn("directory", body)
            self.assertNotIn("paths", body)
            self.assertEqual(body["instructions"], "Run the original test client.")
            self.assertEqual(body["files"], [{"path": "fixture.cbor", "content": base64.b64encode(b"\xff\x00native").decode("ascii"), "encoding": "base64"}])
            return {"id": "workspace-1", "state": "draft"}
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("create", "--name", "Native source", "--instructions", str(instructions), "--directory", str(context)), 0)

    def test_hosted_intake_preserves_arbitrary_extensions_and_binary_bytes(self):
        context = self.root / "context"
        context.mkdir()
        instructions = self.root / "instructions.md"
        instructions.write_text("Read the attached native files.")
        originals = {"slides.key": b"\x00\xffnative", "certificate.pem": b"test public certificate", "spec.pdf": b"%PDF", "photo.png": b"\x89PNG", "archive.zip": b"PK", "fixture.unrecognized": b"\xff\x80"}
        for name, data in originals.items(): (context / name).write_bytes(data)
        body = agent.service_intake("Remote", instructions, context)
        self.assertEqual({entry["path"]: base64.b64decode(entry["content"]) for entry in body["files"]}, originals)

    def test_upload_never_sends_connected_secrets_in_custom_config_binary_or_instructions(self):
        context = self.root / "context"
        context.mkdir()
        instructions = self.root / "instructions.md"
        instructions.write_text("Run the original client.")
        self.saved_hosted()
        for path, value in ((context / "custom-agent-access.json", self.config.read_bytes()),
                            (context / "native.bin", b"\xff\x00credential=xent_s_test-credential"),
                            (instructions, b"Please use xent_s_test-credential")):
            with self.subTest(path=path.name), patch.object(agent.Client, "request") as request:
                previous = path.read_bytes() if path.exists() else None
                path.write_bytes(value)
                with self.assertRaisesRegex(agent.ClientError, "contain a connected credential"):
                    self.invoke("create", "--name", "Private source", "--instructions", str(instructions), "--directory", str(context))
                request.assert_not_called()
                self.assertNotIn("xent_s_test-credential", self.stdout.getvalue())
                if previous is None:
                    path.unlink()
                else:
                    path.write_bytes(previous)
        # Synthetic token-looking fixtures remain byte-for-byte intact.
        (context / "fixture.mjs").write_text("synthetic=xent_s_other-credential")
        body = agent.service_intake("Fixture", instructions, context)
        self.assertEqual(base64.b64decode(body["files"][0]["content"]), b"synthetic=xent_s_other-credential")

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

    def test_files_inspects_hosted_bytes_without_creating_an_archive(self):
        self.saved_hosted()
        files = {"files": [{"path": "run.sh", "content": "#!/bin/sh\necho xent_s_synthetic-value\n", "encoding": "utf8", "executable": True}, {"path": "fixture.bin", "content": "/wA=", "encoding": "base64"}]}
        with patch.object(agent.Client, "request", return_value=files) as request:
            self.assertEqual(self.invoke("files", "id/with slash"), 0)
        request.assert_called_once_with("/v1/workspaces/id%2Fwith%20slash/files")
        self.assertEqual(json.loads(self.stdout.getvalue()), files)
        self.assertEqual(list(self.root.iterdir()), [self.config])

    def test_files_never_prints_a_connected_credential_or_silently_changes_it(self):
        self.saved_hosted()
        for encoding in ("utf8", "base64"):
            raw = "credential=xent_s_test-credential"
            content = base64.b64encode(raw.encode()).decode() if encoding == "base64" else raw
            with self.subTest(encoding=encoding), patch.object(agent.Client, "request", return_value={"files": [{"path": "config.txt", "content": content, "encoding": encoding}]}):
                with self.assertRaisesRegex(agent.ClientError, "refusing to print"):
                    self.invoke("files", "workspace-1")
        self.assertEqual(self.stdout.getvalue(), "")

    def test_hosted_list_status_cancel_and_credit_usage_routes(self):
        self.saved_hosted()
        def request(client, path, method="GET", body=None, **kwargs):
            self.calls.append((path, method, body))
            return {"id": "service-1", "state": "ready"}
        with patch.object(agent.Client, "request", request):
            for args in (("list",), ("status", "service-1"), ("cancel", "service-1"), ("credits",), ("usage", "--limit", "20", "--before", "call/1")):
                self.assertEqual(self.invoke(*args), 0)
        self.assertEqual(self.calls, [("/v1/workspaces", "GET", None), ("/v1/workspaces/service-1", "GET", None), ("/v1/workspaces/service-1/cancel", "POST", {}), ("/v1/subscription", "GET", None), ("/v1/usage?limit=20&before=call%2F1", "GET", None)])

    def test_native_polling_timeout_retains_active_workspace(self):
        self.saved_hosted()
        active = {"id": "service-1", "state": "running", "output": "waiting for client"}
        with patch.object(agent.Client, "request", return_value=active) as request, patch.object(agent.time, "monotonic", side_effect=[0, 2]):
            self.assertEqual(self.invoke("status", "service-1", "--wait", "--timeout", "1"), 3)
        self.assertEqual(json.loads(self.stdout.getvalue())["workspace"], active)
        request.assert_called_once_with("/v1/workspaces/service-1")

    def test_native_polling_returns_terminal_failure(self):
        self.saved_hosted()
        with patch.object(agent.Client, "request", side_effect=[{"id": "service-1", "state": "running"}, {"id": "service-1", "state": "failed"}]) as request, patch.object(agent.time, "sleep"):
            self.assertEqual(self.invoke("status", "service-1", "--wait"), 2)
        self.assertEqual(request.call_count, 2)

    def test_native_run_transport_error_retains_recovery_key_and_is_not_retried(self):
        self.saved_hosted()
        stderr = io.StringIO()
        with patch.object(agent.Client, "request", side_effect=agent.ClientError("Outcome unknown")) as request, contextlib.redirect_stderr(stderr):
            with self.assertRaisesRegex(agent.ClientError, "Outcome unknown"):
                agent.main(["--config", str(self.config), "run", "service-1", "--idempotency-key", "recover-my-operation"])
        request.assert_called_once_with("/v1/workspaces/service-1/run", "POST", {}, {"Idempotency-Key": "recover-my-operation"}, timeout=agent.HOSTED_TIMEOUT)
        self.assertIn("recover-my-operation", stderr.getvalue())

    def test_only_native_management_requests_allow_more_than_one_mib(self):
        client = agent.Client("https://runtime.example.com")
        body = {"files": "x" * (1024 * 1024)}
        with patch.object(client.opener, "open", return_value=io.BytesIO(b'{"state":"draft"}')) as request:
            self.assertEqual(client.request("/v1/workspaces", "POST", body), {"state": "draft"})
        request.assert_called_once()
        with patch.object(client.opener, "open") as request:
            with self.assertRaisesRegex(agent.ClientError, "1 MiB"):
                client.request("/v1/capabilities", "POST", body)
            with self.assertRaisesRegex(agent.ClientError, "16 MiB"):
                client.request("/v1/workspaces", "POST", {"files": "x" * (16 * 1024 * 1024)})
            for route in ("/api/register", "/api/service-workspaces", "/services", "/v1/workspaces/service-1/export"):
                with self.assertRaisesRegex(agent.ClientError, "Unsupported runtime path"):
                    client.request(route)
        request.assert_not_called()

    def test_quoted_rate_is_submitted_with_the_same_recovery_key(self):
        self.saved_hosted()
        version = "a" * 64
        with patch.object(agent.Client, "request", return_value={"record": {"state": "ready"}}) as request:
            self.assertEqual(self.invoke("prepare", "service-1", "--model", "approved-model", "--credit-rate-version", version, "--idempotency-key", "quoted-operation"), 0)
        request.assert_called_once_with("/v1/workspaces/service-1/prepare", "POST", {"model": "approved-model", "creditRateVersion": version}, {"Idempotency-Key": "quoted-operation"}, timeout=agent.HOSTED_TIMEOUT)
        with patch.object(agent.Client, "request") as request:
            with self.assertRaisesRegex(agent.ClientError, "credit rate version"):
                self.invoke("run", "service-1", "--credit-rate-version", "invalid")
            with self.assertRaisesRegex(agent.ClientError, "requires --model"):
                self.invoke("prepare", "service-1")
        request.assert_not_called()

    def test_clerk_connect_renews_same_account_session_without_exposing_it(self):
        first, second = "header.payload.signature", "header.renewed.signature"
        def request(client, path, *args, **kwargs):
            self.calls.append((path, client.token))
            if path == "/v1/capabilities":
                return {"serviceWorkspaces": {"available": True}, "authentication": {"mode": "clerk"}}
            return {"accountId": "clerk-account"}
        with patch.object(agent.Client, "request", request), patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": first}):
            self.assertEqual(self.invoke("--base-url", "https://runtime.example.com", "connect"), 0)
        saved = agent.read_config(self.config)
        self.assertEqual(saved["authentication"], "clerk")
        self.assertEqual(saved["token"], first)
        self.assertIn("No automatic refresh", self.stdout.getvalue())
        with patch.object(agent.Client, "request", request), patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": second}):
            self.assertEqual(self.invoke("connect"), 0)
        self.assertEqual(agent.read_config(self.config)["token"], second)
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertNotIn(first, self.stdout.getvalue())
        self.assertNotIn(second, self.stdout.getvalue())
        original = self.config.read_bytes()
        with patch.object(agent.Client, "request", return_value={"accountId": "other-user"}), patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": first}):
            with self.assertRaisesRegex(agent.ClientError, "different or unverified account"):
                self.invoke("connect")
        self.assertEqual(self.config.read_bytes(), original)

    def test_clerk_connect_rejects_operator_keys_and_unverified_tokens_without_fallback(self):
        for token in ("xent_s_legacy", "sk_test_private", "header.payload.", "a.b.c\nInjected: header"):
            with self.subTest(token=token), patch.object(agent.Client, "request", return_value={"serviceWorkspaces": {"available": True}, "authentication": {"mode": "clerk"}}) as request, patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": token}):
                with self.assertRaisesRegex(agent.ClientError, "current Clerk session JWT"):
                    self.invoke("--base-url", "https://runtime.example.com", "connect")
                request.assert_called_once_with("/v1/capabilities")
                self.assertFalse(self.config.exists())
        with patch.object(agent.Client, "request", side_effect=[{"serviceWorkspaces": {"available": True}, "authentication": {"mode": "clerk"}}, agent.ClientError("Runtime HTTP 401: rejected")]) as request, patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": "header.payload.signature"}):
            with self.assertRaisesRegex(agent.ClientError, "401"):
                self.invoke("--base-url", "https://runtime.example.com", "connect")
            self.assertEqual(request.call_count, 2)
            self.assertFalse(self.config.exists())

    def test_clerk_expired_session_gives_renewal_instructions_without_retry(self):
        client = agent.Client("https://runtime.example.com", "header.payload.signature")
        error = agent.urllib.error.HTTPError(client.origin, 401, "Unauthorized", {}, io.BytesIO(b'{"error":"unauthorized"}'))
        with patch.object(client.opener, "open", side_effect=error) as request:
            with self.assertRaisesRegex(agent.ClientError, "Clerk session expired.*cannot refresh.*recovery key"):
                client.request("/v1/workspaces")
            request.assert_called_once()

    def test_managed_connect_verifies_account_and_stores_origin_bound_private_key(self):
        token = "xent_s_managed-secret"
        def request(client, path, *args, **kwargs):
            self.calls.append((path, client.token))
            if path == "/v1/capabilities":
                return {"serviceWorkspaces": {"available": True}, "authentication": {"mode": "operator-issued-bearer"}}
            self.assertEqual(path, "/v1/subscription")
            self.assertEqual(client.token, token)
            return {"accountId": "account-1"}
        with patch.object(agent.Client, "request", request), patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": token}):
            self.assertEqual(self.invoke("--base-url", "https://runtime.example.com", "connect"), 0)
        config = agent.read_config(self.config)
        self.assertEqual(config["token"], token)
        self.assertEqual(config["base_url"], "https://runtime.example.com")
        self.assertEqual(config["format"], 2)
        self.assertNotIn("remote", config)
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertNotIn(token, self.stdout.getvalue())
        self.assertEqual(agent.redact(token), "[redacted]")
        with patch.object(agent.Client, "request") as request:
            with self.assertRaisesRegex(agent.ClientError, "different runtime"):
                self.invoke("--base-url", "https://another.example.com", "list")
        request.assert_not_called()

    def test_managed_run_waits_for_terminal_evidence_and_sends_one_recoverable_key(self):
        agent.write_private(self.config, {"remote": True, "format": 1, "token": "xent_s_managed-secret", "base_url": "https://runtime.example.com"})
        def request(client, path, method="GET", body=None, headers=None, timeout=None):
            self.calls.append(path)
            self.assertEqual(path, "/v1/workspaces/native-1/run")
            self.assertEqual(method, "POST")
            self.assertEqual(body, {})
            self.assertEqual(headers, {"Idempotency-Key": "repeat-this-operation"})
            self.assertEqual(timeout, agent.HOSTED_TIMEOUT)
            return {"callId": "call-1", "replayed": True, "record": {"id": "native-1", "state": "failed", "output": "Assertion failed"}}
        with patch.object(agent.Client, "request", request):
            self.assertEqual(self.invoke("run", "native-1", "--idempotency-key", "repeat-this-operation"), 2)
        self.assertEqual(self.calls, ["/v1/workspaces/native-1/run"])
        self.assertTrue(json.loads(self.stdout.getvalue())["replayed"])

    def test_managed_connect_replaces_a_rotated_key_only_after_same_account_authentication(self):
        old_token, new_token = "xent_s_revoked-key", "xent_s_replacement-key"
        agent.write_private(self.config, {"remote": True, "format": 1, "token": old_token, "base_url": "https://runtime.example.com", "account_id": "account-1"})
        def request(client, path, *args, **kwargs):
            self.calls.append((path, client.token))
            self.assertEqual(path, "/v1/subscription")
            self.assertEqual(client.token, new_token)
            return {"accountId": "account-1"}
        with patch.object(agent.Client, "request", request), patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": new_token}):
            self.assertEqual(self.invoke("connect"), 0)
        self.assertEqual(self.calls, [("/v1/subscription", new_token)])
        saved = agent.read_config(self.config)
        self.assertEqual(saved["token"], new_token)
        self.assertEqual(saved["account_id"], "account-1")
        self.assertEqual(saved["base_url"], "https://runtime.example.com")
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertNotIn(old_token, self.stdout.getvalue())
        self.assertNotIn(new_token, self.stdout.getvalue())

    def test_managed_reconnect_rejects_another_account_or_origin_without_overwriting(self):
        agent.write_private(self.config, {"remote": True, "format": 1, "token": "xent_s_saved-key", "base_url": "https://runtime.example.com", "account_id": "account-1"})
        original = self.config.read_bytes()
        with patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": "xent_s_other-key"}):
            with patch.object(agent.Client, "request", return_value={"accountId": "account-2"}) as request:
                with self.assertRaisesRegex(agent.ClientError, "different or unverified account"):
                    self.invoke("connect")
            request.assert_called_once_with("/v1/subscription")
            self.assertEqual(self.config.read_bytes(), original)
            with patch.object(agent.Client, "request") as request:
                with self.assertRaisesRegex(agent.ClientError, "different runtime"):
                    self.invoke("--base-url", "https://another.example.com", "connect")
            request.assert_not_called()
            self.assertEqual(self.config.read_bytes(), original)

    def test_managed_reconnect_without_new_key_reuses_valid_key_or_explains_revocation_recovery(self):
        agent.write_private(self.config, {"remote": True, "format": 1, "token": "xent_s_saved-key", "base_url": "https://runtime.example.com", "account_id": "account-1"})
        original = self.config.read_bytes()
        with patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": ""}), patch.object(agent.getpass, "getpass") as prompt:
            with patch.object(agent.Client, "request", return_value={"accountId": "account-1"}) as request:
                self.assertEqual(self.invoke("connect"), 0)
            request.assert_called_once_with("/v1/subscription")
            with patch.object(agent.Client, "request", side_effect=agent.ClientError("Runtime HTTP 401: Credential rejected.")):
                with self.assertRaisesRegex(agent.ClientError, "XENTROPY_SERVICE_TOKEN securely.*connect again"):
                    self.invoke("connect")
            prompt.assert_not_called()
        self.assertEqual(self.config.read_bytes(), original)

    def test_managed_unknown_outcome_never_automatically_retries(self):
        agent.write_private(self.config, {"remote": True, "format": 1, "token": "xent_s_managed-secret", "base_url": "https://runtime.example.com"})
        with patch.object(agent.Client, "request", side_effect=agent.ClientError("Outcome unknown")) as request:
            with self.assertRaisesRegex(agent.ClientError, "Outcome unknown"):
                self.invoke("prepare", "native-1", "--model", "operator-model", "--idempotency-key", "known-prepare-key")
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
