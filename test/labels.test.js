import { test } from "node:test";
import assert from "node:assert/strict";
import {
  convergeDoNotMergeLabel,
  DO_NOT_MERGE_LABEL,
  LabelsClient,
  PR_AUTOMATION_CONSTANTS,
} from "../dist/index.js";

/**
 * A LabelsClient over a fake API answering the read with `readStatus` and
 * the create with `createStatus`, and the requests it received.
 */
function fakeLabels({ readStatus, createStatus = 201 }) {
  const calls = [];
  const client = new LabelsClient({
    token: "test-token",
    fetch: async (url, init = {}) => {
      const method = init.method ?? "GET";
      calls.push({ url, method, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
      const status = method === "GET" ? readStatus : createStatus;
      return { ok: status < 300, status, statusText: "" };
    },
  });
  return { client, calls };
}

const LABELS_URL = "https://api.github.com/repos/acme/widgets/labels";
const READ = { url: `${LABELS_URL}/do-not-merge`, method: "GET" };

test("the label the sweep creates is the one the workflows render", () => {
  assert.equal(PR_AUTOMATION_CONSTANTS.__DO_NOT_MERGE_LABEL__, DO_NOT_MERGE_LABEL);
});

test("a label that exists is read and never written", async () => {
  const { client, calls } = fakeLabels({ readStatus: 200 });
  assert.deepEqual(await convergeDoNotMergeLabel(client, "acme", "widgets", false), {
    label: "do-not-merge",
    outcome: "already-exists",
  });
  assert.deepEqual(calls, [READ]);
});

test("a label that is absent is created with its color and description", async () => {
  const { client, calls } = fakeLabels({ readStatus: 404 });
  assert.deepEqual(await convergeDoNotMergeLabel(client, "acme", "widgets", false), {
    label: "do-not-merge",
    outcome: "created",
  });
  assert.deepEqual(calls, [
    READ,
    {
      url: LABELS_URL,
      method: "POST",
      body: {
        name: "do-not-merge",
        color: "B60205",
        description: "Opts a pull request out of auto-merge and auto-rebase",
      },
    },
  ]);
});

test("a dry run reads the label and creates nothing", async () => {
  const { client, calls } = fakeLabels({ readStatus: 404 });
  const result = await convergeDoNotMergeLabel(client, "acme", "widgets", true);
  assert.equal(result.outcome, "created");
  assert.deepEqual(calls, [READ]);
});

test("a failed create throws naming the repo and the status", async () => {
  const { client } = fakeLabels({ readStatus: 404, createStatus: 403 });
  await assert.rejects(
    () => convergeDoNotMergeLabel(client, "acme", "widgets", false),
    /Failed to create label do-not-merge on acme\/widgets: 403/,
  );
});

test("a read failure other than a 404 throws and creates nothing", async () => {
  const { client, calls } = fakeLabels({ readStatus: 500 });
  await assert.rejects(
    () => convergeDoNotMergeLabel(client, "acme", "widgets", false),
    /Failed to read label do-not-merge on acme\/widgets: 500/,
  );
  assert.deepEqual(calls, [READ]);
});
