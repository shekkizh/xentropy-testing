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
        self.stdout = io.StringIO()
        self.calls = []
        agent.SECRETS.clear()


    def invoke(self, *args, hosted=False):
        with contextlib.redirect_stdout(self.stdout), contextlib.redirect_stderr(io.StringIO()):
            return agent.main((["--remote"] if hosted else []) + ["--config", str(self.config), *args])

    def saved_local(self):
        agent.write_private(self.config, {"name": "test-agent", "token": "xen_local-credential", "base_url": "http://127.0.0.1:4317", "format": 1, "remote": False})










    def test_local_create_saves_paths_without_reading_original_files(self):
        self.saved_local()
        context = self.root / "context"
        context.mkdir()
        instructions = self.root / "instructions.pdf"
        instructions.write_bytes(b"%PDF native binary instructions")
        (context / "huge.binary").write_bytes(b"x" * (agent.MAX_SERVICE_FILES + 1))
        def request(client, path, method="GET", body=None, **kwargs):
            self.assertEqual((path, method), ("/api/service-workspaces", "POST"))
            self.assertNotIn("files", body)
            self.assertEqual(body["directory"], str(context.resolve()))
            self.assertEqual(body["paths"], [str(instructions.resolve())])
            self.assertNotIn("%PDF", body["instructions"])
            return {"id": "local-1", "state": "draft"}
        with patch.object(agent.Client, "request", request), patch.object(agent, "read_regular_file", side_effect=AssertionError("Must not read local contents")), patch.object(agent.os, "walk", side_effect=AssertionError("Must not scan local directories")):
            self.assertEqual(self.invoke("create", "--name", "Original source", "--instructions", str(instructions), "--directory", str(context), hosted=False), 0)

    def test_remote_intake_preserves_arbitrary_extensions_and_binary_bytes(self):
        context = self.root / "context"
        context.mkdir()
        instructions = self.root / "instructions.md"
        instructions.write_text("Read the attached native files.")
        originals = {"slides.key": b"\x00\xffnative", "certificate.pem": b"test public certificate", "spec.pdf": b"%PDF", "photo.png": b"\x89PNG", "archive.zip": b"PK", "fixture.unrecognized": b"\xff\x80"}
        for name, data in originals.items(): (context / name).write_bytes(data)
        body = agent.service_intake("Remote", instructions, context)
        self.assertEqual({entry["path"]: base64.b64decode(entry["content"]) for entry in body["files"]}, originals)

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
                   "directory": str(self.root), "paths": [str(self.root / "request.cbor")]}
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
            self.assertEqual(self.invoke("list", hosted=False), 0)
            self.assertEqual(self.invoke("prepare", "service-1", "--model", "selected-model", "--wait", hosted=False), 0)
            self.assertEqual(self.invoke("run", "service-1", "--wait", hosted=False), 2)
            self.assertEqual(self.invoke("status", "id/with slash", hosted=False), 0)
            self.assertEqual(self.invoke("cancel", "service-1", hosted=False), 0)
            self.assertEqual(self.invoke("export", "service-1", "--output", str(output), hosted=False), 0)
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
            self.assertEqual(self.invoke("status", "service-1", "--wait", "--timeout", "1", hosted=False), 3)
        self.assertEqual(json.loads(self.stdout.getvalue())["workspace"], active)
        request.assert_called_once_with("/api/service-workspaces/service-1")

    def test_native_run_transport_error_is_not_retried(self):
        self.saved_local()
        with patch.object(agent.Client, "request", side_effect=agent.ClientError("Outcome unknown")) as request:
            with self.assertRaisesRegex(agent.ClientError, "Outcome unknown"):
                self.invoke("run", "service-1", "--wait", hosted=False)
        request.assert_called_once_with("/api/service-workspaces/service-1/run", "POST", {})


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

    def test_clerk_connect_renews_same_account_session_without_exposing_it(self):
        first, second = "header.payload.signature", "header.renewed.signature"
        def request(client, path, *args, **kwargs):
            self.calls.append((path, client.token))
            if path == "/v1/capabilities":
                return {"serviceWorkspaces": {"available": True}, "authentication": {"mode": "clerk"}}
            return {"accountId": "clerk-account"}
        with patch.object(agent.Client, "request", request), patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": first}):
            self.assertEqual(self.invoke("--remote", "--base-url", "https://runtime.example.com", "connect"), 0)
        saved = agent.read_config(self.config)
        self.assertEqual(saved["authentication"], "clerk")
        self.assertEqual(saved["token"], first)
        self.assertIn("No automatic refresh", self.stdout.getvalue())
        with patch.object(agent.Client, "request", request), patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": second}):
            self.assertEqual(self.invoke("--remote", "connect"), 0)
        self.assertEqual(agent.read_config(self.config)["token"], second)
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertNotIn(first, self.stdout.getvalue())
        self.assertNotIn(second, self.stdout.getvalue())
        original = self.config.read_bytes()
        with patch.object(agent.Client, "request", return_value={"accountId": "other-user"}), patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": first}):
            with self.assertRaisesRegex(agent.ClientError, "different or unverified account"):
                self.invoke("--remote", "connect")
        self.assertEqual(self.config.read_bytes(), original)

    def test_clerk_connect_rejects_operator_keys_and_unverified_tokens_without_fallback(self):
        for token in ("xent_s_legacy", "sk_test_private", "header.payload.", "a.b.c\nInjected: header"):
            with self.subTest(token=token), patch.object(agent.Client, "request", return_value={"serviceWorkspaces": {"available": True}, "authentication": {"mode": "clerk"}}) as request, patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": token}):
                with self.assertRaisesRegex(agent.ClientError, "current Clerk session JWT"):
                    self.invoke("--remote", "--base-url", "https://runtime.example.com", "connect")
                request.assert_called_once_with("/v1/capabilities")
                self.assertFalse(self.config.exists())
        with patch.object(agent.Client, "request", side_effect=[{"serviceWorkspaces": {"available": True}, "authentication": {"mode": "clerk"}}, agent.ClientError("Runtime HTTP 401: rejected")]) as request, patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": "header.payload.signature"}):
            with self.assertRaisesRegex(agent.ClientError, "401"):
                self.invoke("--remote", "--base-url", "https://runtime.example.com", "connect")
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
            self.assertEqual(self.invoke("--remote", "--base-url", "https://runtime.example.com", "connect", hosted=False), 0)
        config = agent.read_config(self.config)
        self.assertEqual(config["token"], token)
        self.assertEqual(config["base_url"], "https://runtime.example.com")
        self.assertIs(config["remote"], True)
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertNotIn(token, self.stdout.getvalue())
        self.assertEqual(agent.redact(token), "[redacted]")
        with patch.object(agent.Client, "request") as request:
            with self.assertRaisesRegex(agent.ClientError, "different execution mode"):
                self.invoke("list", hosted=False)
            with self.assertRaisesRegex(agent.ClientError, "different runtime"):
                self.invoke("--remote", "--base-url", "https://another.example.com", "list", hosted=False)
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
            self.assertEqual(self.invoke("--remote", "run", "native-1", "--idempotency-key", "repeat-this-operation", hosted=False), 2)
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
            self.assertEqual(self.invoke("--remote", "connect", hosted=False), 0)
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
                    self.invoke("--remote", "connect", hosted=False)
            request.assert_called_once_with("/v1/subscription")
            self.assertEqual(self.config.read_bytes(), original)
            with patch.object(agent.Client, "request") as request:
                with self.assertRaisesRegex(agent.ClientError, "different runtime"):
                    self.invoke("--remote", "--base-url", "https://another.example.com", "connect", hosted=False)
            request.assert_not_called()
            self.assertEqual(self.config.read_bytes(), original)

    def test_managed_reconnect_without_new_key_reuses_valid_key_or_explains_revocation_recovery(self):
        agent.write_private(self.config, {"remote": True, "format": 1, "token": "xent_s_saved-key", "base_url": "https://runtime.example.com", "account_id": "account-1"})
        original = self.config.read_bytes()
        with patch.dict(os.environ, {"XENTROPY_SERVICE_TOKEN": ""}), patch.object(agent.getpass, "getpass") as prompt:
            with patch.object(agent.Client, "request", return_value={"accountId": "account-1"}) as request:
                self.assertEqual(self.invoke("--remote", "connect", hosted=False), 0)
            request.assert_called_once_with("/v1/subscription")
            with patch.object(agent.Client, "request", side_effect=agent.ClientError("Runtime HTTP 401: Credential rejected.")):
                with self.assertRaisesRegex(agent.ClientError, "XENTROPY_SERVICE_TOKEN securely.*connect again"):
                    self.invoke("--remote", "connect", hosted=False)
            prompt.assert_not_called()
        self.assertEqual(self.config.read_bytes(), original)

    def test_managed_unknown_outcome_never_automatically_retries(self):
        agent.write_private(self.config, {"remote": True, "format": 1, "token": "xent_s_managed-secret", "base_url": "https://runtime.example.com"})
        with patch.object(agent.Client, "request", side_effect=agent.ClientError("Outcome unknown")) as request:
            with self.assertRaisesRegex(agent.ClientError, "Outcome unknown"):
                self.invoke("--remote", "prepare", "native-1", "--model", "operator-model", "--idempotency-key", "known-prepare-key", hosted=False)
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
