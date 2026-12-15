// © 2023 Amazon Web Services, Inc. or its affiliates. All Rights Reserved.
// This AWS Content is provided subject to the terms of the AWS Customer Agreement available at
// http://aws.amazon.com/agreement or other written agreement between Customer and either
// Amazon Web Services, Inc. or Amazon Web Services EMEA SARL or both.
import React, { useState, useEffect, useRef } from "react";
import {
  Box,
  Button,
  Header,
  Pagination,
  Table,
  TextFilter,
  CollectionPreferences,
  SpaceBetween
} from "@awsui/components-react";
import { useCollection } from "@awsui/collection-hooks";
import { getSessionLogs, fetchLogs, getSession, deleteSessionLogs } from "../Shared/RequestService";
import "../../index.css";
import params from "../../parameters.json";
import { auditWindow, canReuseAudit } from "./auditCache.mjs";
import { CSVLink } from "react-csv";

const COLUMN_DEFINITIONS = [
  {
    id: "eventID",
    sortingField: "eventID",
    header: "eventID",
    cell: (item) => item.eventID,
    minWidth: 180,
  },
  {
    id: "eventName",
    sortingField: "eventName",
    header: "eventName",
    cell: (item) => item.eventName,
    minWidth: 200,
  },
  {
    id: "eventSource",
    sortingField: "eventSource",
    header: "eventSource",
    cell: (item) => item.eventSource,
    minWidth: 200,
  },
  {
    id: "eventTime",
    sortingField: "eventTime",
    header: "eventTime",
    cell: (item) => item.eventTime,
    minWidth: 180,
  },
];

const MyCollectionPreferences = ({ preferences, setPreferences }) => {
  return (
    <CollectionPreferences
      title="Preferences"
      confirmLabel="Confirm"
      cancelLabel="Cancel"
      preferences={preferences}
      onConfirm={({ detail }) => setPreferences(detail)}
      pageSizePreference={{
        title: "Page size",
        options: [
          { value: 10, label: "10 Logs" },
          { value: 30, label: "30 Logs" },
          { value: 50, label: "50 Logs" },
        ],
      }}
      wrapLinesPreference={{
        label: "Wrap lines",
        description: "Check to see all the text and wrap the lines",
      }}
      visibleContentPreference={{
        title: "Select visible columns",
        options: [
          {
            label: "Log properties",
            options: [
              { id: "eventID", label: "eventID" },
              { id: "eventName", label: "eventName" },
              { id: "eventSource", label: "eventSource" },
              { id: "eventTime", label: "eventTime" },
            ],
          },
        ],
      }}
    />
  );
};

function EmptyState({ title, subtitle, action }) {
  return (
    <Box textAlign="center">
      <Box variant="strong">{title}</Box>
      <Box variant="p" padding={{ bottom: "s" }}>
        {subtitle}
      </Box>
      {action}
    </Box>
  );
}

function Logs(props) {
  const [allItems, setAllItems] = useState([]);
  const csvLink = useRef();
  const [preferences, setPreferences] = useState({
    pageSize: 10,
    visibleContent: ["eventID", "eventName", "eventSource", "eventTime"],
  });

  const {
    items,
    actions,
    filteredItemsCount,
    collectionProps,
    filterProps,
    paginationProps,
  } = useCollection(allItems, {
    filtering: {
      empty: <EmptyState title="No logs" subtitle="No logs to display" />,
      noMatch: (
        <EmptyState
          title="No matches"
          subtitle="Your search didn't return any records."
          action={
            <Button onClick={() => actions.setFiltering("")}>
              Clear filter
            </Button>
          }
        />
      ),
    },
    pagination: { pageSize: preferences.pageSize },
    sorting: {},
    selection: {},
  });

  const { selectedItems } = collectionProps;
  const [tableLoading, setTableLoading] = useState(true);
  const [refreshLoading, setRefreshLoading] = useState(false);

  const [error, setError] = useState(false);
  const [provisional, setProvisional] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer;
    let poll;
    const item = props.item;
    const active = item.status === "in progress";
    const cloudWatch = params.cloudWatchAudit;
    setAllItems([]);
    setTableLoading(true);
    setError(false);

    async function load() {
      const now = Date.now();
      const audit = active ? null : auditWindow(item.endTime);
      const pending = cloudWatch && !active && now < audit.refreshAt;
      setProvisional(Boolean(pending));
      if (pending) {
        timer = setTimeout(() => setRevision(n => n + 1), audit.refreshAt - now + 1000);
      }
      let row = await getSession(item.id);
      if (cancelled) return;
      if (row === undefined) throw new Error("Could not read audit cache");
      const reuse = !active && row && (!cloudWatch || canReuseAudit(row, audit, now));
      if (!reuse) {
        if (row) await deleteSessionLogs({ id: item.id });
        if (cancelled) return;
        const expiry = Math.floor(now / 1000) + (active ? 0 : 432000);
        const created = await AddSessionLogs(expiry, active ? new Date(now).toISOString() : audit.endTime, item.username);
        row = created ? null : await getSession(item.id);
        if (!created && !row) throw new Error("Could not start audit lookup");
      }
      // Another viewer may have started the same lookup concurrently.
      const deadline = Date.now() + 5 * 60 * 1000;
      while (!row?.queryId) {
        if (cancelled) return;
        if (Date.now() >= deadline) throw new Error("Audit lookup timed out");
        await new Promise(resolve => { poll = setTimeout(resolve, 3000); });
        if (cancelled) return;
        row = await getSession(item.id);
        if (cloudWatch && !active && !canReuseAudit(row, audit, Date.now())) row = null;
      }
      if (cancelled) return;
      const logs = await fetchLogs({ queryId: row.queryId });
      if (!Array.isArray(logs)) throw new Error("Could not fetch audit results");
      if (!cancelled) setAllItems(await addMeta(logs));
    }

    load().catch(() => {
      if (!cancelled) setError(true);
    }).finally(() => {
      if (!cancelled) {
        setTableLoading(false);
        setRefreshLoading(false);
      }
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.item.id, props.item.status, props.item.endTime, revision]);

  function handleRefresh() {
    setRefreshLoading(true);
    setRevision(n => n + 1);
  }

  async function addMeta(items) {
    // eslint-disable-next-line array-callback-return
    items.map((item) => {
      item.username = props.item.email;
      item.accountName = props.item.accountName;
      item.accountId = props.item.accountId;
    });
    return items;
  }

  function AddSessionLogs(expiry,endTime,username) {
    const data = {
      id: props.item.id,
      startTime: props.item.startTime,
      endTime: endTime,
      username: username,
      accountId: props.item.accountId,
      role: props.item.role,
      approver_ids: props.item.approver_ids,
      expireAt: expiry
    };
    return getSessionLogs(data)
  }

  function handleDownload() {
    csvLink.current.link.click();
  }

  return (
    <div className="container">
      <Table
        {...collectionProps}
        resizableColumns="true"
        loading={tableLoading}
        loadingText="Fetching session logs"
        header={
          <Header
            counter={
              selectedItems.length
                ? `(${selectedItems.length}/${allItems.length})`
                : `(${allItems.length})`
            }
            description={error ? "Could not load session logs. Retry the lookup." : provisional
              ? "Results are provisional. This view will refresh 15 minutes after the audit window closes."
              : "Session activity logs are delivered in near real time"}
            actions={
              <SpaceBetween size="s" direction="horizontal">
              {(props.item.status === "in progress" || error) &&
                <Button
                  iconName="refresh"
                  onClick={handleRefresh}
                  loading={refreshLoading}
                />
                }
                
                <div>
                  <Button
                    disabled={allItems.length === 0}
                    variant="primary"
                    onClick={handleDownload}
                    iconName="download"
                    iconAlign="left"
                  >
                    Download
                  </Button>
                  <CSVLink
                    data={allItems}
                    filename="session_logs.csv"
                    className="hidden"
                    ref={csvLink}
                    target="_blank"
                  />
                </div>
              </SpaceBetween>
            }
          >
            Session activity logs
          </Header>
        }
        filter={
          <div className="input-container">
            <TextFilter
              {...filterProps}
              filteringPlaceholder="Search Logs"
              countText={filteredItemsCount}
              className="input-filter"
            />
          </div>
        }
        columnDefinitions={COLUMN_DEFINITIONS}
        visibleColumns={preferences.visibleContent}
        pagination={<Pagination {...paginationProps} />}
        preferences={
          <MyCollectionPreferences
            preferences={preferences}
            setPreferences={setPreferences}
          />
        }
        items={items}
      />
    </div>
  );
}

export default Logs;
