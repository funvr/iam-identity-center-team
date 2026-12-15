// TEAM includes an hour for credentials issued just before revocation.
export function auditWindow(endTime) {
  const end = Date.parse(endTime) + 60 * 60 * 1000;
  return { endTime: new Date(end).toISOString(), refreshAt: end + 15 * 60 * 1000 };
}

export function canReuseAudit(row, window, now) {
  if (!row || row.endTime !== window.endTime || row.expireAt <= now / 1000) return false;
  const created = Date.parse(row.createdAt);
  if (now >= window.refreshAt && !(created >= window.refreshAt)) return false;
  // Allow a concurrent lookup to finish, but retry abandoned lookups.
  return Boolean(row.queryId) || now - created < 5 * 60 * 1000;
}
