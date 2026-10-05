"""Agent helper contract tests; all HTTP is mocked, no hosted spending."""
import contextlib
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


if __name__ == "__main__":
    unittest.main()
