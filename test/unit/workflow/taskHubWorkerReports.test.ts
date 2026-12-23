/*
Copyright 2026 The Dapr Authors
Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at
    http://www.apache.org/licenses/LICENSE-2.0
Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type Interceptor } from "@connectrpc/connect";
import { TaskHubWorker } from "../../../src/workflow/engine";
import { WorkItemSchema, type WorkItem } from "../../../src/proto/dapr/proto/durabletask/v1/orchestrator_service_pb";
import { OrchestrationStatus } from "../../../src/proto/dapr/proto/durabletask/v1/orchestration_pb";
import { newExecutionStartedEvent } from "../../../src/workflow/engine/worker/protoHelpers";
import { FakeSidecar, advance, settleIo, waitFor } from "../../fixtures/FakeSidecar";

jest.setTimeout(30_000);

const activityItem = (completionToken: string, taskId = 1, name = "activity"): WorkItem =>
  create(WorkItemSchema, {
    request: { case: "activityRequest", value: { name, taskId, workflowInstance: { instanceId: "wf" } } },
    completionToken,
  });

const workflowItem = (completionToken: string): WorkItem =>
  create(WorkItemSchema, {
    request: {
      case: "workflowRequest",
      value: { instanceId: "wf", newEvents: [newExecutionStartedEvent("workflow", "wf")] },
    },
    completionToken,
  });

const unavailable = () => {
  throw new ConnectError("sidecar busy", Code.Unavailable);
};

const failWith =
  (code: Code, message = "rejected") =>
  () => {
    throw new ConnectError(message, code);
  };

/** Fails the first answer only. */
const failFirst = (answer: () => void) => {
  let answered = 0;
  return () => {
    if (answered++ === 0) answer();
  };
};

const healthPing = (): WorkItem => create(WorkItemSchema, { request: { case: "healthPing", value: {} } });

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Blocks the event loop for ms, as a long synchronous activity does: the timers that come due meanwhile run as
 * soon as it is free, before the worker reads what arrived.
 */
const blockEventLoop = (ms: number) => jest.advanceTimersByTime(ms);

type Kind = "activity" | "workflow";

describe("TaskHubWorker reports against a fake sidecar", () => {
  let sidecar: FakeSidecar;
  let worker: TaskHubWorker | undefined;

  const startWorker = async (
    options: { maxMessageSize?: number; result?: string; slow?: Promise<unknown>; interceptors?: Interceptor[] } = {},
  ) => {
    worker = new TaskHubWorker(sidecar.address, undefined, false, options.maxMessageSize, {
      interceptors: options.interceptors,
    });
    worker.registry.addNamedActivity("activity", () => options.result ?? "result");
    worker.registry.addNamedActivity("slow", async () => {
      await options.slow;
      return "late";
    });
    worker.registry.addNamedOrchestrator("workflow", () => options.result ?? "done");
    await worker.start();
    await waitFor(() => sidecar.streams.length === 1, "the first stream");
    return Date.now();
  };

  const item = (kind: Kind, token: string) => (kind === "activity" ? activityItem(token) : workflowItem(token));
  const reports = (kind: Kind) => (kind === "activity" ? sidecar.activityReports : sidecar.workflowReports);
  const answer = (kind: Kind, fn: () => void) => {
    if (kind === "activity") sidecar.answerActivity = fn;
    else sidecar.answerWorkflow = fn;
  };
  /** When each report arrived, relative to start, and the deadline it was sent with. */
  const attempts = (kind: Kind, start: number) => reports(kind).map((report) => [report.at - start, report.timeoutMs]);
  /** How long the worker waited to reconnect after stream n (1-based) closed. */
  const reconnectGap = (n: number) => sidecar.hellos[n] - sidecar.streams[n - 1].closedAt!;
  const failedTask = (kind: Kind, index: number) => {
    const report = reports(kind)[index];
    if (kind === "activity") {
      const message = sidecar.activityReports[index].message;
      expect(message.result).toBeUndefined();
      return { token: message.completionToken, failure: message.failureDetails };
    }
    const action = sidecar.workflowReports[index].message.actions[0].workflowActionType;
    expect(action.case).toBe("completeWorkflow");
    const complete = action.value as { workflowStatus: OrchestrationStatus; failureDetails?: unknown };
    expect(complete.workflowStatus).toBe(OrchestrationStatus.FAILED);
    return { token: report.message.completionToken, failure: complete.failureDetails };
  };

  beforeEach(async () => {
    // Real sockets, fake clock: setImmediate stays real so the event loop can be turned for I/O.
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    // No jitter: every delay is exactly its nominal value (reconnects add their fixed 25 percent).
    jest.spyOn(Math, "random").mockReturnValue(0.5);
    sidecar = await FakeSidecar.start();
  });

  afterEach(async () => {
    let stopped = false;
    const stopping = worker?.stop().then(() => (stopped = true));
    await advance(60_000, () => stopped);
    await stopping;
    worker = undefined;
    await sidecar.stop();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("echoes the completion token in activity and workflow reports", async () => {
    await startWorker();
    sidecar.deliver(1, activityItem("activity-token"));
    sidecar.deliver(1, workflowItem("workflow-token"));
    await waitFor(() => sidecar.activityReports.length === 1 && sidecar.workflowReports.length === 1, "reports");
    expect(sidecar.activityReports[0].message).toMatchObject({
      instanceId: "wf",
      taskId: 1,
      completionToken: "activity-token",
      result: '"result"',
    });
    expect(sidecar.workflowReports[0].message).toMatchObject({ instanceId: "wf", completionToken: "workflow-token" });
    expect(sidecar.workflowReports[0].message.actions[0].workflowActionType.value).toMatchObject({
      workflowStatus: OrchestrationStatus.COMPLETED,
      result: '"done"',
    });
  });

  it.each<Kind>(["activity", "workflow"])(
    "retries a failed %s report from 0.5s, doubling to 5s, until 60s, then closes the stream for a rerun",
    async (kind) => {
      answer(kind, unavailable);
      const start = await startWorker();
      sidecar.deliver(1, item(kind, "token"));
      await advance(70_000, () => sidecar.streams[0].closedByWorker);
      expect(attempts(kind, start)).toEqual([
        [0, 30_000],
        [500, 30_000],
        [1_500, 30_000],
        [3_500, 30_000],
        [7_500, 30_000],
        [12_500, 30_000],
        [17_500, 30_000],
        [22_500, 30_000],
        [27_500, 30_000],
        [32_500, 27_500],
        [37_500, 22_500],
        [42_500, 17_500],
        [47_500, 12_500],
        [52_500, 7_500],
        [57_500, 2_500],
      ]);
      expect(sidecar.streams[0].closedAt! - start).toBe(57_500);

      // daprd reruns the work on the next stream, with a new token.
      answer(kind, () => undefined);
      await advance(5_000, () => sidecar.streams.length === 2);
      sidecar.deliver(2, item(kind, "rerun-token"));
      await waitFor(() => reports(kind).length === 16, "the rerun's report");
      expect(reports(kind)[15].message.completionToken).toBe("rerun-token");
      await advance(60_000);
      expect(reports(kind)).toHaveLength(16);
      expect(sidecar.streams[1].closed).toBe(false);
    },
  );

  it("gives each attempt the smaller of 30s and the time left as its deadline", async () => {
    // A sidecar that never answers: every attempt runs into its deadline.
    sidecar.answerActivity = (_report, signal) =>
      new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const start = await startWorker();
    sidecar.deliver(1, activityItem("token"));
    await advance(70_000, () => sidecar.streams[0].closedByWorker);
    expect(attempts("activity", start)).toEqual([
      [0, 30_000],
      [30_500, 29_500],
    ]);
    expect(sidecar.streams[0].closedAt! - start).toBe(60_000);
  });

  it("sends each attempt's deadline in whole milliseconds", async () => {
    // A real clock has fractions of a millisecond; gRPC rejects a fractional grpc-timeout header.
    let calls = 0;
    const clock = performance.now.bind(performance);
    jest.spyOn(performance, "now").mockImplementation(() => clock() + (calls++ % 4) * 0.25);
    sidecar.answerActivity = unavailable;
    await startWorker();
    sidecar.deliver(1, activityItem("token"));
    await advance(70_000, () => sidecar.streams[0].closedByWorker);
    expect(sidecar.activityReports.length).toBeGreaterThanOrEqual(14);
    for (const report of sidecar.activityReports) {
      expect(Number.isInteger(report.timeoutMs)).toBe(true);
      expect(report.message.failureDetails).toBeUndefined();
    }
  });

  it("starts no attempt after a backoff that ended late with too little time left", async () => {
    // The 0.5s backoff after the first attempt ends with the event loop blocked until 0.2s of the 60s are left.
    // The clock jumps only from the backoff's end, so the check made before the backoff cannot see the jump:
    // only the check after it can stop the next attempt.
    const clock = performance.now.bind(performance);
    let backoffEndsAt = Infinity;
    jest.spyOn(performance, "now").mockImplementation(() => {
      const at = clock();
      return at >= backoffEndsAt ? at + 59_700 : at;
    });
    sidecar.answerActivity = unavailable;
    const start = await startWorker();
    backoffEndsAt = clock() + 500;
    sidecar.deliver(1, activityItem("token"));
    await advance(5_000, () => sidecar.streams[0].closedByWorker);
    // Without that check, a second attempt goes out at 0.5s with no deadline at all.
    expect(attempts("activity", start)).toEqual([[0, 30_000]]);
    expect(sidecar.streams[0].closedAt! - start).toBe(500);
  });

  it.each([
    {
      secondFailsAfter: 29_000,
      expected: [
        [0, 30_000],
        [29_500, 30_000],
        [59_500, 500],
      ],
      closedAt: 59_500,
    },
    {
      secondFailsAfter: 29_100,
      expected: [
        [0, 30_000],
        [29_500, 30_000],
      ],
      closedAt: 58_600,
    },
  ])(
    "starts no attempt with under 0.5s of the 60s left (second attempt fails after $secondFailsAfter ms)",
    async ({ secondFailsAfter, expected, closedAt }) => {
      sidecar.answerActivity = async (report) => {
        const attempt = sidecar.activityReports.indexOf(report) + 1;
        if (attempt === 1) await later(29_000);
        if (attempt === 2) await later(secondFailsAfter);
        unavailable();
      };
      const start = await startWorker();
      sidecar.deliver(1, activityItem("token"));
      await advance(70_000, () => sidecar.streams[0].closedByWorker);
      expect(attempts("activity", start)).toEqual(expected);
      expect(sidecar.streams[0].closedAt! - start).toBe(closedAt);
    },
  );

  it("takes the answer to a report that a blocked event loop reads only after the report's deadline", async () => {
    // Without a token, a report that seemed to fail would close the stream, and daprd would rerun the work.
    let blocked = false;
    // A synchronous activity that starts right after the report goes out holds the event loop for 30.5s.
    const blockAfterReport: Interceptor = (next) => (req) => {
      const answer = next(req);
      if (req.method.name === "CompleteActivityTask" && !blocked) {
        blocked = true;
        blockEventLoop(30_500);
      }
      return answer;
    };
    await startWorker({ interceptors: [blockAfterReport] });
    sidecar.deliver(1, activityItem(""));
    await advance(5_000, () => sidecar.activityReports.length === 1);
    await advance(5_000);
    expect(blocked).toBe(true);
    expect(sidecar.activityReports).toHaveLength(1);
    expect(sidecar.streams).toHaveLength(1);
    expect(sidecar.streams[0].closed).toBe(false);
  });

  it.each<Kind>(["activity", "workflow"])(
    "makes one attempt at the %s report without a completion token, then closes the stream for a rerun",
    async (kind) => {
      answer(kind, unavailable);
      const start = await startWorker();
      sidecar.deliver(1, item(kind, ""));
      await advance(5_000, () => sidecar.streams[0].closedByWorker);
      expect(attempts(kind, start)).toEqual([[0, 30_000]]);
      expect(sidecar.streams[0].closedAt! - start).toBe(0);

      answer(kind, () => undefined);
      await advance(5_000, () => sidecar.streams.length === 2);
      sidecar.deliver(2, item(kind, ""));
      await waitFor(() => reports(kind).length === 2, "the rerun's report");
      await advance(60_000);
      expect(reports(kind)).toHaveLength(2);
      expect(sidecar.streams[1].closed).toBe(false);
    },
  );

  it("stops retrying when the worker shuts down", async () => {
    sidecar.answerActivity = unavailable;
    await startWorker();
    sidecar.deliver(1, activityItem("token"));
    await advance(1_000);
    expect(sidecar.activityReports).toHaveLength(2);
    let stopped = false;
    const stopping = worker!.stop().then(() => (stopped = true));
    await advance(100, () => stopped);
    expect(stopped).toBe(true);
    await stopping;
    await advance(60_000);
    expect(sidecar.activityReports).toHaveLength(2);
  });

  it("stops retrying when the work item's stream closes, and leaves the next stream open", async () => {
    sidecar.answerActivity = unavailable;
    await startWorker();
    sidecar.deliver(1, activityItem("token"));
    await advance(200);
    // daprd restarts: it reruns the work item on the next stream.
    sidecar.streams[0].end();
    await advance(70_000);
    expect(sidecar.activityReports).toHaveLength(1);
    expect(sidecar.streams).toHaveLength(2);
    expect(sidecar.streams[1].closed).toBe(false);
  });

  it("stops every report retrying on a stream once one of them gives up and closes it", async () => {
    sidecar.answerActivity = unavailable;
    const start = await startWorker();
    sidecar.deliver(1, activityItem("token-1", 1));
    await advance(5_000);
    sidecar.deliver(1, activityItem("token-2", 2));
    await advance(70_000, () => sidecar.streams[0].closedByWorker);
    // The first report gave up at 57.5s and closed the stream. The second, 5s behind it, would have gone on
    // until 62.5s; it stopped with the stream instead.
    expect(sidecar.streams[0].closedAt! - start).toBe(57_500);
    await advance(60_000);
    const second = sidecar.activityReports.filter((report) => report.message.taskId === 2);
    expect(second.length).toBeGreaterThan(1);
    expect(Math.max(...second.map((report) => report.at - start))).toBeLessThanOrEqual(57_500);
    expect(sidecar.streams).toHaveLength(2);
    expect(sidecar.streams[1].closed).toBe(false);
  });

  it("neither retries nor closes the stream when a workflow turn's report is answered Aborted", async () => {
    sidecar.answerWorkflow = failWith(Code.Aborted, "result may not have been saved");
    await startWorker();
    sidecar.deliver(1, workflowItem("token"));
    await advance(70_000);
    expect(sidecar.workflowReports).toHaveLength(1);
    expect(sidecar.streams).toHaveLength(1);
    expect(sidecar.streams[0].closed).toBe(false);
  });

  it("retries an activity report answered Aborted", async () => {
    sidecar.answerActivity = failFirst(failWith(Code.Aborted));
    const start = await startWorker();
    sidecar.deliver(1, activityItem("token"));
    await advance(5_000);
    expect(attempts("activity", start)).toEqual([
      [0, 30_000],
      [500, 30_000],
    ]);
    expect(sidecar.streams[0].closed).toBe(false);
  });

  it.each(
    [Code.NotFound, Code.AlreadyExists].flatMap((code) =>
      (["activity", "workflow"] as Kind[]).map((kind) => ({ kind, code, name: Code[code] })),
    ),
  )("drops the $kind report answered $name: nothing waits for it", async ({ kind, code }) => {
    answer(kind, failWith(code));
    await startWorker();
    sidecar.deliver(1, item(kind, "token"));
    await advance(70_000);
    expect(reports(kind)).toHaveLength(1);
    expect(sidecar.streams).toHaveLength(1);
    expect(sidecar.streams[0].closed).toBe(false);
  });

  it.each(
    [Code.InvalidArgument, Code.OutOfRange].flatMap((code) =>
      (["activity", "workflow"] as Kind[]).map((kind) => ({ kind, code, name: Code[code] })),
    ),
  )("reports the task as failed (ReportRejected) when its $kind report is answered $name", async ({ kind, code }) => {
    answer(kind, failFirst(failWith(code, "bad report")));
    await startWorker();
    sidecar.deliver(1, item(kind, "token"));
    await advance(70_000);
    expect(reports(kind)).toHaveLength(2);
    expect(failedTask(kind, 1)).toMatchObject({
      token: "token",
      failure: { errorType: "ReportRejected", errorMessage: expect.stringContaining("bad report") },
    });
    if (kind === "workflow") {
      // The failed turn keeps the version the turn ran with.
      expect(sidecar.workflowReports[0].message.version).toBeDefined();
      expect(sidecar.workflowReports[1].message.version).toEqual(sidecar.workflowReports[0].message.version);
    }
    expect(sidecar.streams[0].closed).toBe(false);
  });

  it.each<Kind>(["activity", "workflow"])(
    "reports the task as failed (ResultTooLarge) when the %s result exceeds the worker's gRPC message limit",
    async (kind) => {
      await startWorker({ maxMessageSize: 1024, result: "x".repeat(4096) });
      sidecar.deliver(1, item(kind, "token"));
      await advance(70_000);
      // The oversized report never left the worker.
      expect(reports(kind)).toHaveLength(1);
      expect(failedTask(kind, 0)).toMatchObject({
        token: "token",
        failure: { errorType: "ResultTooLarge", errorMessage: expect.stringContaining("writeMaxBytes") },
      });
      expect(sidecar.streams[0].closed).toBe(false);
    },
  );

  it.each<Kind>(["activity", "workflow"])(
    "reports the task as failed (ResultTooLarge) when daprd answers the %s report is over its message limit",
    async (kind) => {
      answer(
        kind,
        failFirst(failWith(Code.ResourceExhausted, "grpc: received message larger than max (5242880 vs. 4194304)")),
      );
      await startWorker();
      sidecar.deliver(1, item(kind, "token"));
      await advance(70_000);
      expect(reports(kind)).toHaveLength(2);
      expect(failedTask(kind, 1)).toMatchObject({ token: "token", failure: { errorType: "ResultTooLarge" } });
      expect(sidecar.streams[0].closed).toBe(false);
    },
  );

  it("retries a report answered ResourceExhausted for any other reason", async () => {
    sidecar.answerActivity = failFirst(failWith(Code.ResourceExhausted, "too many requests"));
    const start = await startWorker();
    sidecar.deliver(1, activityItem("token"));
    await advance(5_000);
    expect(attempts("activity", start)).toEqual([
      [0, 30_000],
      [500, 30_000],
    ]);
    expect(sidecar.activityReports[1].message.result).toBe('"result"');
  });

  it("closes the stream when the sidecar rejects the report that fails the task too, backing off the reruns", async () => {
    // Nothing reports the task, so the work reruns instead of leaving the workflow waiting. A rejection that
    // lasts loops at the growing reconnect backoff.
    sidecar.answerActivity = failWith(Code.InvalidArgument);
    await startWorker();
    for (let n = 1; n <= 3; n++) {
      sidecar.deliver(n, activityItem(`token-${n}`));
      await advance(10_000, () => sidecar.streams[n - 1].closedByWorker);
      expect(sidecar.activityReports).toHaveLength(2 * n);
      expect(sidecar.activityReports[2 * n - 1].message.failureDetails?.errorType).toBe("ReportRejected");
      expect(sidecar.streams[n - 1].closedByWorker).toBe(true);
      await advance(10_000, () => sidecar.streams.length === n + 1);
    }
    expect([reconnectGap(1), reconnectGap(2), reconnectGap(3)]).toEqual([1_250, 2_500, 5_000]);
  });

  it.each([
    { name: "its stream closed", stop: () => sidecar.streams[0].end() },
    { name: "the worker stopped", stop: () => void worker!.stop() },
  ])("sends no report failing the task when $name while the rejected report was in flight", async ({ stop }) => {
    // daprd reruns the work instead, and without a token a late failure report could land on the rerun.
    sidecar.answerActivity = async (report) => {
      if (report.message.failureDetails) return;
      await later(1_000);
      failWith(Code.InvalidArgument)();
    };
    await startWorker();
    sidecar.deliver(1, activityItem("token"));
    await waitFor(() => sidecar.activityReports.length === 1, "the report");
    stop();
    await advance(10_000);
    expect(sidecar.activityReports).toHaveLength(1);
  });

  it("does not send the report of work without a token whose stream closed while it ran", async () => {
    // daprd reruns that work, and without a token it could take this late report for another execution.
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    sidecar.answerActivity = failFirst(unavailable);
    await startWorker({ slow });
    sidecar.deliver(1, activityItem("", 2, "slow"));
    sidecar.deliver(1, activityItem("", 1));
    await advance(5_000, () => sidecar.streams[0].closedByWorker);
    release();
    await advance(5_000, () => sidecar.streams.length === 2);
    await advance(5_000);
    expect(sidecar.activityReports.map((report) => report.message.taskId)).toEqual([1]);
  });

  it("still sends the report of work without a token that ends while the worker stops", async () => {
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    await startWorker({ slow });
    sidecar.deliver(1, activityItem("", 2, "slow"));
    await advance(1_000);
    let stopped = false;
    const stopping = worker!.stop().then(() => (stopped = true));
    await advance(1_000);
    release();
    await advance(5_000, () => stopped);
    await stopping;
    expect(sidecar.activityReports.map((report) => report.message.result)).toEqual(['"late"']);
  });

  describe("reconnecting", () => {
    it("backs off a stream whose report failed soon after it opened, though retries kept it open past 10s", async () => {
      sidecar.answerActivity = unavailable;
      await startWorker();
      sidecar.streams[0].end();
      await advance(5_000, () => sidecar.streams.length === 2);
      expect(reconnectGap(1)).toBe(1_250);

      sidecar.deliver(2, activityItem("token"));
      await advance(70_000, () => sidecar.streams[1].closedByWorker);
      await advance(10_000, () => sidecar.streams.length === 3);
      expect(reconnectGap(2)).toBe(2_500);
    });

    it("backs off a stream whose report was rejected after 10s of retries and whose failure report failed too", async () => {
      // The stream counts as failed from the first report's first attempt, not from the failure report's.
      let attempt = 0;
      sidecar.answerActivity = (report) => {
        if (!report.message.failureDetails && ++attempt === 7) failWith(Code.InvalidArgument)();
        unavailable();
      };
      await startWorker();
      sidecar.streams[0].end();
      await advance(5_000, () => sidecar.streams.length === 2);
      expect(reconnectGap(1)).toBe(1_250);

      sidecar.deliver(2, activityItem("token"));
      await advance(100_000, () => sidecar.streams[1].closedByWorker);
      // Seven attempts over 17.5s, then the failure report in its place retried for 60s.
      expect(sidecar.activityReports.findIndex((report) => report.message.failureDetails)).toBe(7);
      await advance(10_000, () => sidecar.streams.length === 3);
      expect(reconnectGap(2)).toBe(2_500);
    });

    it("backs off streams that end within 10s, even when they deliver work", async () => {
      await startWorker();
      for (let n = 1; n <= 3; n++) {
        sidecar.deliver(n, activityItem(`token-${n}`));
        await waitFor(() => sidecar.activityReports.length === n, "the report");
        await advance(1_000);
        sidecar.streams[n - 1].end();
        await advance(10_000, () => sidecar.streams.length === n + 1);
      }
      expect([reconnectGap(1), reconnectGap(2), reconnectGap(3)]).toEqual([1_250, 2_500, 5_000]);
    });

    it.each([
      { name: "ended", fail: (stream: number) => sidecar.streams[stream - 1].end() },
      {
        name: "closed for a failed report",
        fail: (stream: number) => {
          sidecar.answerActivity = unavailable;
          sidecar.deliver(stream, activityItem(""));
        },
      },
    ])("reconnects promptly after a stream that worked for 10s and then $name", async ({ fail }) => {
      await startWorker();
      sidecar.streams[0].end();
      await advance(5_000, () => sidecar.streams.length === 2);
      sidecar.streams[1].end();
      await advance(5_000, () => sidecar.streams.length === 3);
      expect(reconnectGap(2)).toBe(2_500);

      await advance(10_000);
      fail(3);
      await advance(10_000, () => sidecar.streams.length === 4);
      expect(reconnectGap(3)).toBe(1_250);
    });
  });
  describe("stream health", () => {
    it("closes a stream that goes silent after daprd sent a health ping, and reconnects", async () => {
      const start = await startWorker();
      sidecar.deliver(1, healthPing());
      await advance(200_000, () => sidecar.streams[0].closedByWorker, 1_000);
      // 75s of silence, and the 1s every deadline waits before it acts.
      expect(sidecar.streams[0].closedAt! - start).toBe(76_000);
      await advance(5_000, () => sidecar.streams.length === 2);
      expect(sidecar.streams).toHaveLength(2);
      expect(sidecar.streams[1].closed).toBe(false);
    });

    it("keeps an idle stream open when daprd sends no health pings", async () => {
      await startWorker();
      // daprd before 1.19 sends work, then nothing while the stream is idle.
      sidecar.deliver(1, activityItem("token"));
      await waitFor(() => sidecar.activityReports.length === 1, "the report");
      await advance(600_000, undefined, 1_000);
      expect(sidecar.streams).toHaveLength(1);
      expect(sidecar.streams[0].closed).toBe(false);
    });

    it("keeps a stream open while health pings arrive every 30s", async () => {
      await startWorker();
      for (let i = 0; i < 20; i++) {
        sidecar.deliver(1, healthPing());
        await advance(30_000, undefined, 1_000);
      }
      expect(sidecar.streams).toHaveLength(1);
      expect(sidecar.streams[0].closed).toBe(false);
    });

    it("allows for a longer health ping interval configured on daprd", async () => {
      await startWorker();
      for (let i = 0; i < 6; i++) {
        await advance(100_000, undefined, 1_000);
        sidecar.deliver(1, healthPing());
      }
      const lastPing = Date.now();
      await advance(1_000);
      expect(sidecar.streams[0].closed).toBe(false);
      // The pings came every 100s, so the stream is taken as dead after 250s of silence (and 1s more).
      await advance(300_000, () => sidecar.streams[0].closedByWorker, 1_000);
      expect(sidecar.streams[0].closedAt! - lastPing).toBe(251_000);
    });

    it("allows for a longer health ping interval when work items came often before the first ping", async () => {
      // daprd's ping ticker starts with the stream and is not moved by the work items it sends, so the gaps
      // between work items say nothing of the interval.
      await startWorker();
      for (let i = 1; i <= 9; i++) {
        await advance(10_000, undefined, 1_000);
        sidecar.deliver(1, activityItem(`token-${i}`, i));
      }
      await advance(10_000, undefined, 1_000);
      for (let i = 0; i < 3; i++) {
        sidecar.deliver(1, healthPing());
        await advance(100_000, undefined, 1_000);
      }
      expect(sidecar.activityReports).toHaveLength(9);
      expect(sidecar.streams).toHaveLength(1);
      expect(sidecar.streams[0].closed).toBe(false);
      const lastPing = Date.now() - 100_000;
      await advance(300_000, () => sidecar.streams[0].closedByWorker, 1_000);
      expect(sidecar.streams[0].closedAt! - lastPing).toBe(251_000);
    });

    it("does not close a stream whose health ping a blocked event loop reads only after the watchdog's deadline", async () => {
      await startWorker();
      sidecar.deliver(1, healthPing());
      await advance(74_000, undefined, 1_000);
      // The next health ping comes in time, but the event loop is held until 0.5s past the watchdog's deadline.
      sidecar.deliver(1, healthPing());
      blockEventLoop(1_500);
      await advance(5_000, undefined, 1_000);
      expect(sidecar.streams).toHaveLength(1);
      expect(sidecar.streams[0].closed).toBe(false);
    });

    it("keeps the connection when a blocked event loop reads the answer to a PING only after its timeout", async () => {
      await startWorker();
      await advance(1_000);
      // Nothing arrives for 30s, so a PING goes out, and the event loop is held until 0.5s past the PING's 20s timeout.
      blockEventLoop(49_500);
      await advance(5_000);
      expect(sidecar.streams).toHaveLength(1);
      expect(sidecar.streams[0].closed).toBe(false);
    });

    it("reconnects when the connection under the stream goes half-open", async () => {
      await sidecar.stop();
      sidecar = await FakeSidecar.start({ proxy: true });
      const start = await startWorker();
      sidecar.freezeConnections();
      // An HTTP/2 PING after 30s without data goes unanswered for 20s (and 1s more), and the connection is closed.
      await advance(120_000, () => sidecar.streams.length === 2, 1_000);
      expect(sidecar.streams).toHaveLength(2);
      expect(sidecar.hellos[1] - start).toBeLessThanOrEqual(30_000 + 20_000 + 1_000 + 1_500 + 1_000);
      expect(sidecar.streams[1].closed).toBe(false);
    });

    it("reconnects before the hello's deadline when the connection died while no stream was open", async () => {
      await sidecar.stop();
      sidecar = await FakeSidecar.start({ proxy: true });
      await startWorker();
      // daprd ends the stream, and the connection goes half-open before the worker says hello on it again.
      sidecar.streams[0].end();
      await settleIo();
      sidecar.freezeConnections();
      const frozenAt = Date.now();
      await advance(60_000, () => sidecar.streams.length === 2, 250);
      expect(sidecar.streams).toHaveLength(2);
      // After 1.25s of backoff, a hello on the dead connection fails when the PING sent with it goes unanswered for
      // 20s (and 1s more), before the hello's own 30s deadline. After 2.5s more, a hello on a new connection works.
      expect(sidecar.hellos).toHaveLength(2);
      expect(sidecar.hellos[1] - frozenAt).toBeLessThanOrEqual(1_250 + 20_000 + 1_000 + 2_500 + 250);
      expect(sidecar.streams[1].closed).toBe(false);
    });

    it("waits for a slow hello on startup", async () => {
      sidecar.answerHello = async (n) => {
        if (n === 1) await later(45_000);
      };
      worker = new TaskHubWorker(sidecar.address);
      let started = false;
      const starting = worker.start().then(() => (started = true));
      await advance(60_000, () => started, 1_000);
      await starting;
      expect(sidecar.hellos).toHaveLength(1);
      expect(sidecar.streams).toHaveLength(1);
    });

    it("gives up on a hello that does not answer within 30s and tries again", async () => {
      sidecar.answerHello = (n, signal) =>
        n === 2
          ? new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
          : undefined;
      await startWorker();
      sidecar.streams[0].end();
      await advance(60_000, () => sidecar.streams.length === 2, 250);
      expect(sidecar.hellos).toHaveLength(3);
      // 30s for the hello's deadline, then the second reconnect's backoff (2s plus 25 percent).
      expect(sidecar.hellos[2] - sidecar.hellos[1]).toBe(32_500);
    });
  });
});
