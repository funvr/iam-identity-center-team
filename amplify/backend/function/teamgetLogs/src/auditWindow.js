// cwlogs:// URIs are validated by the CloudTrailAuditLogs AllowedPattern, but the
// values interpolated into the query below (accountId, username, role) come from
// a user-supplied request record, so they are wrapped as literal strings using
// CloudWatch Logs Insights' `like "..."` substring-match syntax.
const escapeCwlogsStringLiteral = (value) => `"${String(value).replace(/["\\]/g, "\\$&")}"`;

const parseCwlogsTarget = (target) => target.slice("cwlogs://".length);

export function auditQuery(target, event) {
  const start = Date.parse(event.startTime.S);
  const end = Date.parse(event.endTime.S);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error("Invalid audit window");
  }
  const username = event.username.S.replace(/^idc_/, "");
  const accountId = event.accountId.S;
  const role = event.role.S;
  if (!/^\d{12}$/.test(accountId)) throw new Error("Invalid audit account");
  return {
    logGroupName: parseCwlogsTarget(target),
    startTime: Math.floor(start / 1000),
    endTime: Math.ceil(end / 1000) + 15 * 60,
    queryString: `fields eventID, eventName, eventSource, eventTime | filter recipientAccountId = ${escapeCwlogsStringLiteral(accountId)} | filter tolower(userIdentity.principalId) like ${escapeCwlogsStringLiteral(":" + username.toLowerCase())} | filter userIdentity.sessionContext.sessionIssuer.arn like ${escapeCwlogsStringLiteral(role)} | fields parseDate(eventTime, "yyyy-MM-dd'T'HH:mm:ss[.SSS]X") as eventMs | filter eventMs >= ${start} and eventMs < ${end} | display eventID, eventName, eventSource, eventTime | sort eventTime desc | limit 10000`,
  };
}
