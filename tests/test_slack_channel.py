"""Run with Python 3.12+ and python-dateutil. Never contacts AWS or Slack."""
import os
import runpy
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

SOURCE = Path(__file__).resolve().parents[1] / "amplify/backend/function/teamNotifications/src/index.py"


class ChannelNotifications(unittest.TestCase):
    def setUp(self):
        self.slack = MagicMock()
        self.aws = MagicMock()
        with patch.dict("sys.modules", slack_sdk=self.slack, boto3=self.aws):
            self.handler = runpy.run_path(str(SOURCE))["lambda_handler"]
        self.settings = {"slackToken": "fake", "slackAuditNotificationsChannel": "G12345678"}
        table = self.aws.Session.return_value.resource.return_value.Table.return_value
        table.get_item.return_value = {"Item": self.settings}
        self.event = dict(
            slack_notifications_enabled=True, approvalRequired=True,
            email="requester@example.org", approvers=["reviewer@example.org"],
            approver="reviewer@example.org", accountName="Sandbox", accountId="123456789012",
            role="Test", startTime="2026-12-16T09:00:00Z", time=1,
            sso_login_url="https://example.org/start", justification="<!channel>",
        )

    @patch.dict(os.environ, SETTINGS_TABLE_NAME="test", TEAM_APP_URL="https://team.example.org/")
    def test_channel_only(self):
        client = self.slack.WebClient.return_value
        for status in ("pending", "approved", "rejected", "cancelled", "expired"):
            client.reset_mock()
            self.handler(dict(self.event, status=status), None)
            client.chat_postMessage.assert_called_once()
            client.users_lookupByEmail.assert_not_called()
            args = client.chat_postMessage.call_args.kwargs
            self.assertEqual(args["channel"], "G12345678")
            self.assertNotIn("accessory", args["blocks"][0])
            self.assertNotIn(self.event["sso_login_url"], str(args))
            link = args["blocks"][-1]["text"]
            self.assertEqual(link["type"], "mrkdwn")
            expected = ("<https://team.example.org/approvals/approve|Review request in TEAM>"
                        if status == "pending" else "<https://team.example.org/|Open TEAM>")
            self.assertEqual(link["text"], expected)
            self.assertTrue(all(f["type"] == "plain_text" for f in args["blocks"][1]["fields"]))

    @patch.dict(os.environ, SETTINGS_TABLE_NAME="test", TEAM_APP_URL="https://team.example.org/")
    def test_no_direct_message_fallback(self):
        for channel in ("", "D12345678", "U12345678", "#general"):
            self.settings["slackAuditNotificationsChannel"] = channel
            self.handler(dict(self.event, status="pending"), None)
        self.slack.WebClient.assert_not_called()
