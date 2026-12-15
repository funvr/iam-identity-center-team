//  © 2023 Amazon Web Services, Inc. or its affiliates. All Rights Reserved.
//  This AWS Content is provided subject to the terms of the AWS Customer Agreement available at
//  http: // aws.amazon.com/agreement or other written agreement between Customer and either
//  Amazon Web Services, Inc. or Amazon Web Services EMEA SARL or both.

/* Amplify Params - DO NOT EDIT
	API_TEAM_GRAPHQLAPIENDPOINTOUTPUT
	API_AWSPIM_GRAPHQLAPIIDOUTPUT
	ENV
	REGION
Amplify Params - DO NOT EDIT */
import { auditQuery } from "./auditWindow.js";
import crypto from '@aws-crypto/sha256-js';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { SignatureV4 } from '@aws-sdk/signature-v4';
import { HttpRequest } from '@aws-sdk/protocol-http';
import { default as fetch, Request } from 'node-fetch';

import {
  CloudTrailClient,
  StartQueryCommand,
  DescribeQueryCommand,
} from "@aws-sdk/client-cloudtrail"
import {
  CloudWatchLogsClient,
  StartQueryCommand as CWLogsStartQueryCommand,
  GetQueryResultsCommand as CWLogsGetQueryResultsCommand,
} from "@aws-sdk/client-cloudwatch-logs"
import { STSClient, AssumeRoleCommand } from "@aws-sdk/client-sts"

const { Sha256 } = crypto;
const REGION = process.env.REGION;
const RAW_EVENT_DATA_STORE = process.env.EVENT_DATA_STORE;
const IS_CWLOGS = RAW_EVENT_DATA_STORE.startsWith("cwlogs://");
const EventDataStore = IS_CWLOGS ? RAW_EVENT_DATA_STORE : RAW_EVENT_DATA_STORE.split("/").pop();
const CWLOGS_ASSUME_ROLE_ARN = process.env.CWLOGS_ASSUME_ROLE_ARN || "";
const GRAPHQL_ENDPOINT = process.env.API_TEAM_GRAPHQLAPIENDPOINTOUTPUT;

// const {
//   CloudTrailClient,
//   StartQueryCommand,
//   DescribeQueryCommand,
// } = require("@aws-sdk/client-cloudtrail");

const client = new CloudTrailClient({ region: REGION });

const query = /* GraphQL */ `
  mutation UpdateSessions(
    $input: UpdateSessionsInput!
    $condition: ModelSessionsConditionInput
  ) {
    updateSessions(input: $input, condition: $condition) {
      id
      startTime
      endTime
      username
      accountId
      role
      approver_ids
      queryId
      createdAt
      updatedAt
      owner
    }
  }
`;

/**
 * @type {import('@types/aws-lambda').APIGatewayProxyHandler}
 */

const updateItem = async (id, queryId, condition) => {
  const variables = {
    condition,
    input: {
      id: id,
      queryId: queryId
    } 
  }

  const endpoint = new URL(GRAPHQL_ENDPOINT);

  const signer = new SignatureV4({
    credentials: defaultProvider(),
    region: REGION,
    service: 'appsync',
    sha256: Sha256
  });

  const requestToBeSigned = new HttpRequest({
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      host: endpoint.host
    },
    hostname: endpoint.host,
    body: JSON.stringify({ query, variables }),
    path: endpoint.pathname
  });

  const signed = await signer.sign(requestToBeSigned);
  const request = new Request(endpoint, signed);

  let statusCode = 200;
  let body;
  let response;

  try {
    response = await fetch(request);
    body = await response.json();
    console.log(body);
    if (body.errors) statusCode = 400;
  } catch (error) {
    statusCode = 400;
    body = {
      errors: [
        {
          status: response.status,
          message: error.message,
          stack: error.stack
        }
      ]
    };
  }

  return {
    statusCode,
    body: JSON.stringify(body)
  };
};


const get_query_status = async (queryId) => {
  try {
    const input = {
      EventDataStore: EventDataStore,
      QueryId: queryId,
    };
    const command = new DescribeQueryCommand(input);
    const response = await client.send(command);
    return response.QueryStatus;
  } catch (err) {
    console.log("Error", err);
  }
};

const start_query = async (event) => {
  const startTime = event["startTime"]["S"];
  const endTime = event["endTime"]["S"];
  const  username = event["username"]["S"].replace('idc_', '');
  const accountId = event["accountId"]["S"];
  const role = event["role"]["S"];
  try {
    const input = {
      QueryStatement: `SELECT eventID, eventName, eventSource, eventTime FROM ${EventDataStore} WHERE eventTime > '${startTime}' AND eventTime < '${endTime}' AND lower(useridentity.principalId) LIKE '%:${username}%' AND useridentity.sessionContext.sessionIssuer.arn LIKE '%${role}%' AND recipientAccountId='${accountId}'`,
    };
    const command = new StartQueryCommand(input);
    const response = await client.send(command);
    return response.QueryId;
  } catch (err) {
    console.log("Error", err);
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// When CWLOGS_ASSUME_ROLE_ARN is set, run the query using temporary credentials
// from the role in the log-group's account rather than the Lambda's own role.
// This is how TEAM supports cross-account setups (e.g. querying Control Tower's
// aws-controltower/CloudTrailLogs in the management account from a delegated
// TEAM account) without requiring CloudWatch Observability Access Manager.
const getCwlogsClient = async () => {
  if (!CWLOGS_ASSUME_ROLE_ARN) {
    return new CloudWatchLogsClient({ region: REGION });
  }
  const sts = new STSClient({ region: REGION });
  const response = await sts.send(new AssumeRoleCommand({
    RoleArn: CWLOGS_ASSUME_ROLE_ARN,
    RoleSessionName: "team-audit-query",
    DurationSeconds: 900,
  }));
  return new CloudWatchLogsClient({
    region: REGION,
    credentials: {
      accessKeyId: response.Credentials.AccessKeyId,
      secretAccessKey: response.Credentials.SecretAccessKey,
      sessionToken: response.Credentials.SessionToken,
    },
  });
};

const start_query_cwlogs = async (event, cwlogsClient) => {
  const input = auditQuery(EventDataStore, event);
  const response = await cwlogsClient.send(new CWLogsStartQueryCommand(input));
  return response.queryId;
};

const get_query_status_cwlogs = async (queryId, cwlogsClient) => {
  const response = await cwlogsClient.send(new CWLogsGetQueryResultsCommand({ queryId }));
  return response.status;
};

const poll_query_cwlogs = async (queryId, cwlogsClient) => {
  let status = await get_query_status_cwlogs(queryId, cwlogsClient);
  while (status === "Scheduled" || status === "Running") {
    console.log(status);
    await sleep(1000);
    status = await get_query_status_cwlogs(queryId, cwlogsClient);
  }
  return status;
};

async function lookupCloudWatch(data, client) {
  const queryId = await start_query_cwlogs(data, client);
  const status = await poll_query_cwlogs(queryId, client);
  if (status !== "Complete") throw new Error(`CloudWatch audit query ended with ${status}`);
  console.log("CloudWatch Logs Insights query succeeded - queryId:", queryId);
  // A refresh can replace the cache entry while this lookup is running.
  const condition = { endTime: { eq: data.endTime.S } };
  if (data.expireAt?.N) condition.expireAt = { eq: Number(data.expireAt.N) };
  return updateItem(data.id.S, queryId, condition);
}

export const handler = async (event) => {
  if (IS_CWLOGS) {
    const client = await getCwlogsClient();
    const results = [];
    for (const record of event.Records) {
      results.push(await lookupCloudWatch(record.dynamodb.NewImage, client));
    }
    return results.length === 1 ? results[0] : results;
  }
  const data = event.Records.pop().dynamodb.NewImage;
  const id = data.id.S;
  const queryId = await start_query(data);
  let status = await get_query_status(queryId);
  while (status) {
    console.log(status);
    status = await get_query_status(queryId);
    if (status === "FINISHED") {
      console.log("query Finished - queryId:", queryId );
      const response = await updateItem (id, queryId);
      return response;
    }
  }
};
