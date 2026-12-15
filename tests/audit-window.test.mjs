import { test } from "node:test";
import assert from "node:assert/strict";
import { auditWindow, canReuseAudit } from "../src/components/Sessions/auditCache.mjs";
import { auditQuery } from "../amplify/backend/function/teamgetLogs/src/auditWindow.js";

const row = {
  startTime: { S: "2026-12-15T16:30:00.123Z" },
  endTime: { S: "2026-12-15T16:39:00Z" },
  username: { S: "idc_TestUser" }, accountId: { S: "123456789012" }, role: { S: "TestRole" }
};
test("extend only the scan, retaining exact event-time bounds and identity filters", () => {
  const q = auditQuery("cwlogs://test/group", row);
  assert.equal(q.logGroupName, "test/group");
  assert.equal(q.startTime, 1797352200);
  assert.equal(q.endTime, 1797353640);
  assert.match(q.queryString, /parseDate\(eventTime/);
  assert.match(q.queryString, /eventMs >= 1797352200123 and eventMs < 1797352740000/);
  for (const value of [":testuser", "123456789012", "TestRole"]) assert.ok(q.queryString.includes(value));
  assert.throws(() => auditQuery("cwlogs://test", { ...row, endTime: row.startTime }));
});
test("refresh preliminary results after the hour of credential coverage plus 15 minutes", () => {
  const w = auditWindow("2026-12-15T15:39:00Z");
  assert.equal(w.endTime, "2026-12-15T16:39:00.000Z");
  assert.equal(w.refreshAt, 1797353640000);
  const cached = { endTime: w.endTime, createdAt: row.endTime.S, queryId: "q", expireAt: 1797400000 };
  assert.ok(canReuseAudit(cached, w, w.refreshAt - 1));
  assert.ok(!canReuseAudit(cached, w, w.refreshAt));
  const final = { ...cached, createdAt: new Date(w.refreshAt).toISOString() };
  assert.ok(canReuseAudit(final, w, w.refreshAt + 1));
  assert.ok(!canReuseAudit({ ...final, endTime: row.startTime.S }, w, w.refreshAt));
  assert.ok(!canReuseAudit(final, w, final.expireAt * 1000));
  assert.ok(!canReuseAudit({ ...final, queryId: null }, w, w.refreshAt + 300000));
});
