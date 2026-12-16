# © 2023 Amazon Web Services, Inc. or its affiliates. All Rights Reserved.
# This AWS Content is provided subject to the terms of the AWS Customer Agreement available at
# http: // aws.amazon.com/agreement or other written agreement between Customer and either
# Amazon Web Services, Inc. or Amazon Web Services EMEA SARL or both.
from slack_sdk import WebClient
import os
import json
import boto3
from datetime import datetime, timezone
from dateutil import parser
import re

session = boto3.Session()


def parse_arn(arn):
    # http://docs.aws.amazon.com/general/latest/gr/aws-arns-and-namespaces.html
    elements = arn.split(":")
    result = {
        "arn": elements[0],
        "partition": elements[1],
        "service": elements[2],
        "region": elements[3],
        "account": elements[4],
    }
    if len(elements) == 7:
        result["resourcetype"], result["resource"] = elements[5:]
    elif "/" not in elements[5]:
        result["resource"] = elements[5]
        result["resourcetype"] = None
    else:
        result["resourcetype"], result["resource"] = elements[5].split("/")
    return result


def send_ses_notification(
    source_email, source_arn, subject, message_html, to_addresses, cc_addresses
):
    try:
        # Providing a source arn enables using an SES identity in another account
        if source_arn:
            ses_region = parse_arn(source_arn)["region"]
            ses_client = session.client("ses", region_name=ses_region)

            ses_client.send_email(
                Source=source_email,
                SourceArn=source_arn,
                Destination={"ToAddresses": to_addresses, "CcAddresses": cc_addresses},
                Message={
                    "Subject": {"Data": subject, "Charset": "UTF-8"},
                    "Body": {"Html": {"Data": message_html, "Charset": "UTF-8"}},
                },
            )
        else:
            ses_client = session.client("ses")
            ses_client.send_email(
                Source=source_email,
                Destination={"ToAddresses": to_addresses, "CcAddresses": cc_addresses},
                Message={
                    "Subject": {"Data": subject, "Charset": "UTF-8"},
                    "Body": {"Html": {"Data": message_html, "Charset": "UTF-8"}},
                },
            )
    except Exception as e:
        print(f"Error sending email via SES: {e}")


def send_sns_notification(notification_topic_arn, message, subject):
    sns_client = session.client("sns")
    try:
        sns_client.publish(
            TopicArn=notification_topic_arn,
            Message=message,
            Subject=subject,
        )
    except Exception as e:
        print(f"Error publishing message to SNS: {e}")


def send_slack_notifications(
    audit_message, pending, request_start_time, role, account, duration_hours,
    justification, ticket,
):
    # Delivery is channel-only. Never resolve an email or fall back to a DM.
    if not audit_message:
        return
    try:
        table = session.resource("dynamodb").Table(os.environ["SETTINGS_TABLE_NAME"])
        settings = table.get_item(Key={"id": "settings"}).get("Item", {})
        channel = settings.get("slackAuditNotificationsChannel", "").strip()
        token = settings.get("slackToken")
        if not token or not re.fullmatch(r"[CG][A-Z0-9]{8,}", channel):
            print("Slack channel or bot token missing or invalid")
            return
        start = parser.isoparse(request_start_time).astimezone(timezone.utc)
        fields = [
            ("Account", account), ("Role", role),
            ("Start time", start.strftime("%Y-%m-%d %H:%M UTC")),
            ("Duration", f"{duration_hours} hours"), ("Ticket", ticket),
            ("Justification", justification),
        ]
        # Slack URL buttons require an interaction endpoint even for navigation.
        # A plain link needs only chat:write and goes directly to the deployed app.
        app_url = os.environ["TEAM_APP_URL"].rstrip("/")
        link = (f"<{app_url}/approvals/approve|Review request in TEAM>"
                if pending else f"<{app_url}/|Open TEAM>")
        WebClient(token=token).chat_postMessage(
            channel=channel,
            text="TEAM access request update",
            unfurl_links=False,
            unfurl_media=False,
            blocks=[
                {
                    "type": "section",
                    "text": {"type": "plain_text", "text": audit_message[:3000]},
                },
                {
                    "type": "section",
                    "fields": [
                        {"type": "plain_text", "text": f"{label}\n{value}"[:2000]}
                        for label, value in fields
                    ],
                },
                {"type": "section", "text": {"type": "mrkdwn", "text": link}},
            ],
        )
    except Exception as error:
        # Slack delivery failure must not interrupt account assignment or revocation.
        print(f"Slack channel delivery failed: {type(error).__name__}")


def lambda_handler(event: dict, context):
    ses_notifications_enabled = event.get("ses_notifications_enabled", "")
    ses_source_email = event.get("ses_source_email", "")
    ses_source_arn = event.get("ses_source_arn", "")
    sns_notifications_enabled = event.get("sns_notifications_enabled", "")
    notification_topic_arn = event.get("notification_topic_arn", "")
    slack_notifications_enabled = event.get("slack_notifications_enabled", "")
    if not (
        (ses_notifications_enabled and ses_source_email)
        or (sns_notifications_enabled and notification_topic_arn)
        or (slack_notifications_enabled)
    ):
        # Notifications are disabled or configuration is invalid
        return

    approval_required = event["approvalRequired"]
    request_status = event["status"]
    granted = (
        event.get("grant", {})
        .get("AccountAssignmentCreationStatus", {})
        .get("Status", "")
        == "IN_PROGRESS"
    )
    ended = (
        event.get("revoke", {})
        .get("AccountAssignmentDeletionStatus", {})
        .get("Status", "")
        == "IN_PROGRESS"
    )
    # These statuses are updated in the DDB table after the event is generated, so we update it here
    if ended:
        request_status = "ended"
    if (
        (request_status == "approved" or request_status == "pending")
        and granted
        and not ended
    ):
        request_status = "granted"
    if not granted and not approval_required:
        request_status = "scheduled"
    event.update(
        {
            "status": request_status,
        }
    )

    requester = event["email"]
    approvers = event.get("approvers", "")
    account = f'{event["accountName"]} ({event["accountId"]})'
    role = event["role"]
    request_start_time = event["startTime"]
    duration_hours = event["time"]
    justification = event.get("justification", "No justification provided")
    ticket = event.get("ticketNo", "No ticket provided")
    login_url = event["sso_login_url"]
    sns_message = json.dumps(event)
    slack_audit_message = ""

    match request_status:
        case "pending":
            if approval_required:
                # Notify approvers pending request
                slack_audit_message = (
                    f"{requester} has requested AWS access. Approve or reject the request in TEAM."
                )
                email_to_addresses = approvers
                email_cc_addresses = [requester]
                subject = f"Access request to AWS account - {account}"
                email_message_html = f'<html><body><p><b>{requester}</b> requests access to AWS, please <b>approve or reject this request</b> in <a href="{login_url}">TEAM</a>.</p><p><b>Account:</b> {account}<br /><b>Role:</b> {role}<br /><b>Start Time:</b> {request_start_time}<br /><b>Duration:</b> {duration_hours} hours<br /><b>Justification:</b> {justification}<br /><b>Ticket Number:</b> {ticket}<br /></p></body></html>'
        case "scheduled":
            # Don't need to send a notification if the request start time has already passed
            if datetime.now(timezone.utc) > parser.parse(request_start_time).astimezone(
                timezone.utc
            ):
                return
            # Notify requester request scheduled
            email_to_addresses = [requester]
            email_cc_addresses = []
            subject = f"Scheduled access session for {account}"
            email_message_html = f'<html><body><p>Your AWS access session is scheduled, please open <a href="{login_url}">TEAM</a> to manage requests.</p><p><b>Account:</b> {account}<br /><b>Role:</b> {role}<br /><b>Start Time:</b> {request_start_time}<br /><b>Duration:</b> {duration_hours} hours<br /><b>Justification:</b> {justification}<br /><b>Ticket Number:</b> {ticket}<br /></p></body></html>'
        case "expired":
            slack_audit_message = f"AWS access request by {requester} expired."
            # Notify requester request expired
            email_to_addresses = [requester]
            email_cc_addresses = approvers if approval_required else []
            subject = f"Expired access request for {account}"
            email_message_html = f'<html><body><p>Your AWS access request has expired, please open <a href="{login_url}">TEAM</a> to submit a new request.</p><p><b>Account:</b> {account}<br /><b>Role:</b> {role}<br /><b>Start Time:</b> {request_start_time}<br /><b>Duration:</b> {duration_hours} hours<br /><b>Justification:</b> {justification}<br /><b>Ticket Number:</b> {ticket}<br /></p></body></html>'
        case "ended":
            # Notify requester ended
            email_to_addresses = [requester]
            email_cc_addresses = approvers if approval_required else []
            subject = f"AWS access session ended for {account}"
            email_message_html = f'<html><body><p>Your AWS access session has ended, please open <a href="{login_url}">TEAM</a> to view session activity logs.</p><p><b>Account:</b> {account}<br /><b>Role:</b> {role}<br /><b>Start Time:</b> {request_start_time}<br /><b>Duration:</b> {duration_hours} hours<br /><b>Justification:</b> {justification}<br /><b>Ticket Number:</b> {ticket}<br /></p></body></html>'
        case "granted":
            # Notify requester access granted
            email_to_addresses = [requester]
            email_cc_addresses = approvers if approval_required else []
            subject = f"AWS access session started for {account}"
            email_message_html = f'<html><body><p>Your AWS access session has started. Open <a href="{login_url}">TEAM</a> to manage AWS access requests.</p><p><b>Account:</b> {account}<br /><b>Role:</b> {role}<br /><b>Start Time:</b> {request_start_time}<br /><b>Duration:</b> {duration_hours} hours<br /><b>Justification:</b> {justification}<br /><b>Ticket Number:</b> {ticket}<br /></p></body></html>'
        case "approved":
            # Notify requester request approved
            email_to_addresses = [requester]
            email_cc_addresses = approvers
            subject = f"AWS access request approved for {account}"
            slack_audit_message = f"AWS access request by {requester} was approved by {event['approver']}"
            email_message_html = f'<html><body><p>Your AWS access request has been approved by {event["approver"]}. You will receive a notification when the session has started. Open <a href="{login_url}">TEAM</a> to manage AWS access requests.</p><p><b>Account:</b> {account}<br /><b>Role:</b> {role}<br /><b>Start Time:</b> {request_start_time}<br /><b>Duration:</b> {duration_hours} hours<br /><b>Justification:</b> {justification}<br /><b>Ticket Number:</b> {ticket}<br /></p></body></html>'
        case "rejected":
            # Notify requester request rejected
            slack_audit_message = f"AWS access request by {requester} was rejected by {event['approver']}"
            email_to_addresses = [requester]
            email_cc_addresses = approvers
            subject = f"AWS access request rejected for {account}"
            email_message_html = f'<html><body><p>Your AWS access request has been rejected. Open <a href="{login_url}">TEAM</a> to manage AWS access requests.</p><p><b>Account:</b> {account}<br /><b>Role:</b> {role}<br /><b>Start Time:</b> {request_start_time}<br /><b>Duration:</b> {duration_hours} hours<br /><b>Justification:</b> {justification}<br /><b>Ticket Number:</b> {ticket}<br /></p></body></html>'
        case "cancelled":
            # Notify approvers request cancelled
            email_to_addresses = approvers
            email_cc_addresses = [requester]
            subject = f"AWS access request cancelled for {account}"
            slack_audit_message = (
                f"AWS access request by {requester} was cancelled"
            )
            email_message_html = f'<html><body><p>{requester} cancelled an AWS access request. Open <a href="{login_url}">TEAM</a> to manage AWS access requests.</p><p><b>Account:</b> {account}<br /><b>Role:</b> {role}<br /><b>Start Time:</b> {request_start_time}<br /><b>Duration:</b> {duration_hours} hours<br /><b>Justification:</b> {justification}<br /><b>Ticket Number:</b> {ticket}<br /></p></body></html>'
        case "error":
            # Notify approvers and requester error
            email_to_addresses = [ses_source_email]
            email_cc_addresses = approvers + [requester]
            subject = f"Error handling AWS access for {account}"
            email_message_html = f'<html><body><p>TEAM encountered an error handling AWS access for {requester}. Please review the Step Function logs to troubleshoot the error and ensure access is properly granted or revoked. Open <a href="{login_url}">TEAM</a> to view additional details.</p><p><b>Error Details:</b> {event.get("statusError")}<br /></p><p><b>Account:</b> {account}<br /><b>Role:</b> {role}<br /><b>Start Time:</b> {request_start_time}<br /><b>Duration:</b> {duration_hours} hours<br /><b>Justification:</b> {justification}<br /><b>Ticket Number:</b> {ticket}<br /></p></body></html>'
        case _:
            print(f"Request status unexpected, exiting: {request_status}")
            return

    if ses_notifications_enabled:
        send_ses_notification(
            source_email=ses_source_email,
            source_arn=ses_source_arn,
            message_html=email_message_html,
            subject=subject,
            to_addresses=email_to_addresses,
            cc_addresses=email_cc_addresses,
        )

    if sns_notifications_enabled:
        send_sns_notification(
            message=sns_message,
            subject=subject,
            notification_topic_arn=notification_topic_arn,
        )

    if slack_notifications_enabled:
        send_slack_notifications(
            audit_message=slack_audit_message,
            pending=request_status == "pending",
            role=role,
            account=account,
            request_start_time=request_start_time,
            duration_hours=duration_hours,
            justification=justification,
            ticket=ticket,
        )
