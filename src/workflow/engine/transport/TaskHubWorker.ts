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

import { createClient, type Client, type Interceptor } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { create } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { Dapr } from "../../../proto/dapr/proto/runtime/v1/dapr_pb";
import { GetMetadataRequestSchema } from "../../../proto/dapr/proto/runtime/v1/metadata_pb";
import { context } from "@opentelemetry/api";
import {
  TaskHubSidecarService,
  GetWorkItemsRequestSchema,
  WorkerCapability,
  type WorkItem,
  type WorkflowRequest,
  type ActivityRequest,
  type ActivityResponse,
  type WorkflowResponse,
  WorkflowResponseSchema,
  ActivityResponseSchema,
} from "../../../proto/dapr/proto/durabletask/v1/orchestrator_service_pb";
import {
  OrchestrationStatus,
  TaskFailureDetailsSchema,
} from "../../../proto/dapr/proto/durabletask/v1/orchestration_pb";
import { Registry } from "../worker/Registry";
import { OrchestrationExecutor } from "../worker/OrchestrationExecutor";
import { ActivityExecutor } from "../worker/ActivityExecutor";
import { newCompleteWorkflowAction, newFailureDetails, toError } from "../worker/protoHelpers";
import { Logger } from "../../../logger/Logger";
import { IDaprSerializer } from "../../../serialization/IDaprSerializer";
import { type GrpcChannelOptions, mapGrpcOptions } from "../../../types/workflow/WorkflowClientOption";
import type { BinaryStoreWorkflowPayloadResolver } from "../../payloads/BinaryStoreWorkflowPayloadResolver";
import { getOrchestrationTraceContext, runWithActivityTrace } from "../worker/WorkflowTrace";
import { TransientWorkItemError } from "../worker/TransientWorkItemError";

// A failed report of a work item that carries a completion token is retried until REPORT_RETRY_WINDOW_MS after
// its first attempt. No attempt starts with less than REPORT_MIN_ATTEMPT_MS of the window left.
const REPORT_ATTEMPT_TIMEOUT_MS = 30_000;
const REPORT_RETRY_WINDOW_MS = 60_000;
const REPORT_MIN_ATTEMPT_MS = 500;
const REPORT_BACKOFF_INITIAL_MS = 500;
const REPORT_BACKOFF_MAX_MS = 5_000;
const RECONNECT_BACKOFF_INITIAL_MS = 1_000;
const RECONNECT_BACKOFF_MAX_MS = 30_000;
// A stream that worked for less than this is backed off on reconnect. A stream closed because a report failed
// counts only up to that report's first attempt, not the retries that kept it open.
const HEALTHY_STREAM_MS = 10_000;
const DRAIN_TIMEOUT_MS = 30_000;
const HELLO_TIMEOUT_MS = 30_000;
// HTTP/2 PINGs on the connection while no data arrives on it. daprd accepts one every 8s. A PING's answer is
// read late when a synchronous activity blocks the event loop, so the timeout is long enough to allow for that.
const KEEPALIVE_INTERVAL_MS = 30_000;
const KEEPALIVE_TIMEOUT_MS = 30_000;
// daprd 1.19 and later send a health ping on an idle work-item stream, every 30s by default. A stream on which
// nothing has arrived for this many intervals is taken as dead.
const HEALTH_PING_INTERVAL_MS = 30_000;
const STREAM_SILENCE_INTERVALS = 2.5;
// How late a timer may fire before the event loop is taken to have been blocked.
const TIMER_LATENESS_MS = 1_000;

/** Stream rejections that no amount of reconnecting will fix. */
function isDefinitiveStreamError(error: unknown): boolean {
  return (
    error instanceof ConnectError &&
    (error.code === Code.Unimplemented || error.code === Code.Unauthenticated || error.code === Code.PermissionDenied)
  );
}

/** A work-item stream. Reports of its work items are only valid while it is open. */
interface WorkItemStream {
  readonly controller: AbortController;
  readonly openedAt: number;
  /** When the stream stopped working, if the worker closed it. */
  failedAt?: number;
}

/**
 * Closes a work-item stream on which nothing has arrived for too long, as on a connection that went half-open
 * behind a proxy that still answers HTTP/2 PINGs. It arms only once daprd has sent a health ping on the stream:
 * an older daprd sends nothing on an idle stream. The limit is 2.5 times the longer of the default ping interval
 * and the longest gap seen between messages, so a longer configured interval does not close a working stream.
 */
class StreamWatchdog {
  private lastMessageAt: number;
  private longestGap = 0;
  private armed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private dueAt = 0;

  constructor(openedAt: number, private readonly onSilent: (lastMessageAt: number) => void) {
    this.lastMessageAt = openedAt;
  }

  received(healthPing: boolean): void {
    const at = now();
    this.longestGap = Math.max(this.longestGap, at - this.lastMessageAt);
    this.lastMessageAt = at;
    this.armed ||= healthPing;
    if (this.armed) this.arm(this.limit());
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private limit(): number {
    return STREAM_SILENCE_INTERVALS * Math.max(HEALTH_PING_INTERVAL_MS, this.longestGap);
  }

  private arm(ms: number): void {
    clearTimeout(this.timer);
    this.dueAt = now() + ms;
    this.timer = setTimeout(() => this.check(), ms);
  }

  private check(): void {
    // A timer that fires late means the event loop was blocked, by a long synchronous activity for example.
    // Messages that arrived meanwhile are read only after timers run, so look again once they have been.
    if (now() - this.dueAt > TIMER_LATENESS_MS) {
      this.arm(TIMER_LATENESS_MS);
      return;
    }
    this.timer = undefined;
    this.onSilent(this.lastMessageAt);
  }
}

/** The report of a work item's result to the sidecar. */
interface Report {
  readonly describe: string;
  readonly completionToken: string;
  readonly workflowTurn: boolean;
  send(timeoutMs: number): Promise<unknown>;
  /** The report that fails the task with the given error instead. */
  failTask(errorType: string, errorMessage: string): Report;
}

type ReportOutcome =
  | { kind: "delivered" }
  // Nothing waits for the report any more (NotFound, AlreadyExists).
  | { kind: "dropped"; error: unknown }
  // daprd could not tell whether it saved the workflow turn, and reruns the turn itself.
  | { kind: "aborted"; error: unknown }
  // The sidecar will never take this report.
  | { kind: "rejected"; errorType: "ReportRejected" | "ResultTooLarge"; error: unknown; firstAttemptAt: number }
  // The worker is stopping or the work item's stream closed: daprd reruns the work.
  | { kind: "stopped"; error: unknown }
  | { kind: "undelivered"; error: unknown; firstAttemptAt: number };

function classifyReportFailure(error: unknown, workflowTurn: boolean): "dropped" | "aborted" | "rejected" | "retry" {
  if (!(error instanceof ConnectError)) return "retry";
  switch (error.code) {
    case Code.NotFound:
    case Code.AlreadyExists:
      return "dropped";
    case Code.InvalidArgument:
    case Code.OutOfRange:
      return "rejected";
    case Code.ResourceExhausted:
      return isMessageSizeLimit(error) ? "rejected" : "retry";
    case Code.Aborted:
      return workflowTurn ? "aborted" : "retry";
    default:
      return "retry";
  }
}

/** gRPC's own message size limit: connect's writeMaxBytes here, or grpc-go's maximum message size in daprd. */
function isMessageSizeLimit(error: unknown): boolean {
  return (
    error instanceof ConnectError &&
    error.code === Code.ResourceExhausted &&
    /larger than (max\b|configured writeMaxBytes)/.test(error.rawMessage)
  );
}

function errorMessage(error: unknown): string {
  return error instanceof ConnectError ? error.message : toError(error).message;
}

/** A monotonic clock in milliseconds. */
function now(): number {
  return performance.now();
}

/** Randomises a delay by up to 25 percent either way. */
function jittered(ms: number): number {
  return ms * (0.75 + Math.random() * 0.5);
}

export class TaskHubWorker {
  private readonly logger = new Logger("Workflow", "TaskHubWorker");
  private readonly client: Client<typeof TaskHubSidecarService>;
  private readonly metadataClient: Client<typeof Dapr>;
  private _patchSupport?: Promise<boolean>;
  private readonly _registry: Registry;

  private _isRunning = false;
  private _isReady = false;
  private _runController?: AbortController;
  private _stopPromise?: Promise<void>;
  private _activeWorkItems = 0;
  private _idleWaiters: Array<() => void> = [];
  private _activeActivities = 0;
  // Unlimited unless configured; the Dapr runtime admits work items
  // (workflow.maxConcurrentActivityInvocations). Bounds activities only. Workflow
  // work items are always dispatched: an activity may wait on another workflow's
  // progress (scheduleNewWorkflow returns once the new workflow has started),
  // which needs a workflow work item to run on this worker.
  private readonly _maxConcurrentActivities: number;
  // ponytail: unbounded on purpose; a queued item must never be dropped, as the
  // sidecar keeps it in flight on this stream and its workflow stalls until reconnect.
  private readonly _activityQueue: WorkItem[] = [];
  private _workItemStream?: WorkItemStream;
  private _resolveReady?: () => void;
  private _rejectReady?: (error: unknown) => void;

  constructor(
    hostAddress: string,
    daprApiToken?: string,
    useTLS = false,
    maxMessageSize = 128 * 1024 * 1024,
    grpcOptions?: GrpcChannelOptions,
    private readonly serializer?: IDaprSerializer,
    private readonly payloads?: BinaryStoreWorkflowPayloadResolver,
    maxConcurrentActivities?: number,
  ) {
    if (maxConcurrentActivities !== undefined && !(maxConcurrentActivities >= 1)) {
      throw new Error(`maxConcurrentActivities must be a positive number, got ${maxConcurrentActivities}`);
    }
    this._registry = new Registry();
    this._maxConcurrentActivities = maxConcurrentActivities ?? Infinity;

    const interceptors: Interceptor[] = [...(grpcOptions?.interceptors ?? [])];
    if (daprApiToken) {
      interceptors.push((next) => async (req) => {
        if (!req.header.has("dapr-api-token")) {
          req.header.set("dapr-api-token", daprApiToken);
        }
        return await next(req);
      });
    }

    const baseUrl = `${useTLS ? "https" : "http"}://${hostAddress}`;
    const mapped = mapGrpcOptions(grpcOptions);
    const transport = createGrpcTransport({
      baseUrl,
      interceptors,
      readMaxBytes: mapped.readMaxBytes ?? maxMessageSize,
      writeMaxBytes: mapped.writeMaxBytes ?? maxMessageSize,
      // Detects a dead connection under the work-item stream, which otherwise waits for data forever.
      pingIntervalMs: KEEPALIVE_INTERVAL_MS,
      pingTimeoutMs: KEEPALIVE_TIMEOUT_MS,
    });

    this.client = createClient(TaskHubSidecarService, transport);
    this.metadataClient = createClient(Dapr, transport);
  }

  get registry(): Registry {
    return this._registry;
  }

  get isReady(): boolean {
    return this._isReady;
  }

  async start(): Promise<void> {
    if (this._isRunning) {
      throw new Error("The worker is already running.");
    }

    this._isRunning = true;
    this._isReady = false;
    this._patchSupport = undefined;
    const runController = new AbortController();
    this._runController = runController;

    const ready = new Promise<void>((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });

    this.internalRunWorker(runController.signal).catch((err) => {
      if (runController.signal.aborted) return;
      this.logger.error("Worker failed:", err);
      this._isRunning = false;
      this._isReady = false;
      this._rejectReady?.(err);
      this._resolveReady = undefined;
      this._rejectReady = undefined;
    });

    await ready;
  }

  private async internalRunWorker(signal: AbortSignal): Promise<void> {
    let retryCount = 0;
    let isFirstAttempt = true;

    while (!signal.aborted) {
      let streamYielded = false;
      let stream: WorkItemStream | undefined;
      try {
        // On startup the worker waits for a sidecar that is still starting. On a reconnect, a hello that does not
        // answer is on a dead connection.
        await this.client.hello(create(EmptySchema), {
          signal,
          timeoutMs: isFirstAttempt ? undefined : HELLO_TIMEOUT_MS,
        });
        if (signal.aborted) return;
        // Only an unreachable sidecar on startup is fatal. Once connected,
        // stream errors (a sidecar restart) must be retried.
        isFirstAttempt = false;

        this.logger.info("Connected to sidecar. Waiting for work items...");

        stream = { controller: new AbortController(), openedAt: now() };
        const streamController = stream.controller;
        this._workItemStream = stream;
        const workItems = this.client.getWorkItems(
          create(GetWorkItemsRequestSchema, { capabilities: [WorkerCapability.HEALTH_PING] }),
          { signal: streamController.signal },
        );
        this.markReady();

        const openStream = stream;
        const watchdog = new StreamWatchdog(stream.openedAt, (lastMessageAt) => {
          this.logger.warn(
            `Nothing arrived on the work item stream for ${Math.round(
              (now() - lastMessageAt) / 1000,
            )}s; closing it to reconnect`,
          );
          this.closeStream(openStream, lastMessageAt);
        });
        try {
          for await (const workItem of workItems) {
            if (signal.aborted || streamController.signal.aborted) break;
            streamYielded = true;
            watchdog.received(workItem.request.case === "healthPing");
            // Health pings keep the stream alive through idle proxies and show it works; they carry no work.
            if (workItem.request.case === "healthPing") continue;

            // Workflow work items are dispatched as they arrive. Activities above the cap are
            // queued, never dropped: a work item that is not executed stays registered as in
            // flight on this stream, stalling its workflow until the stream reconnects.
            if (
              workItem.request.case === "activityRequest" &&
              this._activeActivities >= this._maxConcurrentActivities
            ) {
              this._activityQueue.push(workItem);
              this.logger.debug(`Queued activity work item (${this._activityQueue.length} queued)`);
              continue;
            }

            this.dispatchWorkItem(workItem, stream);
          }
        } finally {
          watchdog.stop();
          // Reports still retrying for this stream's work items give up: daprd reruns them.
          streamController.abort();
          if (this._workItemStream === stream) {
            // Queued items belonged to this stream; the sidecar re-delivers them on the next one.
            this._activityQueue.length = 0;
            this._isReady = false;
            this._workItemStream = undefined;
          }
        }

        if (signal.aborted) {
          this.logger.info("Stream ended");
          return;
        }

        if (stream.failedAt !== undefined) {
          this.logger.warn("Closed the work item stream; reconnecting...");
        } else {
          this.logger.warn("Stream abruptly closed, will retry the connection...");
        }
      } catch (err: unknown) {
        if (signal.aborted) return;

        const errorMsg = err instanceof ConnectError ? err.message : String(err);
        if (stream?.failedAt !== undefined) {
          this.logger.warn("Closed the work item stream; reconnecting...");
        } else {
          this.logger.error(`Error on grpc stream: ${errorMsg}`);
        }

        if (isFirstAttempt || (!streamYielded && isDefinitiveStreamError(err))) {
          // Retrying cannot fix a rejected stream (wrong token, missing API); surface it instead of spinning.
          throw err;
        }
        this.logger.info("Connection will be retried...");
      }

      // Only a stream that worked for a while resets the backoff. Otherwise a sidecar that drops the stream,
      // or answers every report with an error, would be reconnected to in a tight loop.
      if (stream && (stream.failedAt ?? now()) - stream.openedAt >= HEALTHY_STREAM_MS) {
        retryCount = 0;
      }
      const delay = Math.min(RECONNECT_BACKOFF_INITIAL_MS * Math.pow(2, retryCount), RECONNECT_BACKOFF_MAX_MS);
      const jitter = delay * 0.5 * Math.random();
      await sleep(delay + jitter, signal);
      retryCount++;
    }
  }

  private dispatchWorkItem(workItem: WorkItem, stream: WorkItemStream): void {
    const requestType = workItem.request;
    if (!requestType) {
      this.logger.warn("Received work item with no request");
      return;
    }

    if (requestType.case === "workflowRequest") {
      const req = requestType.value;
      this.logger.info(`Received "Orchestrator Request" work item with instance id '${req.instanceId}'`);
      this.trackWorkItem(this.executeOrchestrator(req, workItem.completionToken, stream), stream, false);
    } else if (requestType.case === "activityRequest") {
      this.logger.info(`Received "Activity Request" work item`);
      this.trackWorkItem(this.executeActivity(requestType.value, workItem.completionToken, stream), stream, true);
    } else {
      this.logger.warn(`Received unknown work item type`);
    }
  }

  /** Closes a work-item stream so that daprd reruns its work on the next one. */
  private closeStream(stream: WorkItemStream, failedAt: number): void {
    if (stream.controller.signal.aborted) return;
    stream.failedAt = failedAt;
    // Never mark a newer stream as not ready.
    if (this._workItemStream === stream) {
      this._isReady = false;
    }
    stream.controller.abort();
  }

  private trackWorkItem(workPromise: Promise<void>, stream: WorkItemStream, activity: boolean): void {
    this._activeWorkItems++;
    if (activity) {
      this._activeActivities++;
    }
    workPromise
      .catch((err) => {
        this.logger.error("Unhandled error in work item execution:", err);
        // Release unacknowledged work for redelivery.
        this.closeStream(stream, now());
      })
      .finally(() => {
        this._activeWorkItems--;
        if (activity) {
          this._activeActivities--;
        }
        this.drainQueue();
        if (this._activeWorkItems === 0) {
          const waiters = this._idleWaiters;
          this._idleWaiters = [];
          for (const notify of waiters) notify();
        }
      });
  }

  private drainQueue(): void {
    const stream = this._workItemStream;
    // Shutdown and failed streams leave queued items to the sidecar to re-deliver.
    if (this._runController?.signal.aborted || !stream || stream.controller.signal.aborted) return;
    while (this._activeActivities < this._maxConcurrentActivities) {
      const queued = this._activityQueue.shift();
      if (!queued) return;
      this.dispatchWorkItem(queued, stream);
    }
  }

  private whenIdle(): Promise<void> {
    if (this._activeWorkItems === 0) return Promise.resolve();
    return new Promise((resolve) => this._idleWaiters.push(resolve));
  }

  /**
   * Reports a work item's result to the sidecar. A report the sidecar will never take fails the task instead,
   * and one that cannot be delivered closes the work item's stream, so that daprd reruns the work on the next.
   * replaced is set when report fails the task in place of a rejected one: the rejection, and when that report
   * was first sent.
   */
  private async deliverReport(
    report: Report,
    stream: WorkItemStream,
    replaced?: { error: unknown; firstAttemptAt: number },
  ): Promise<void> {
    const outcome = await this.sendReport(report, stream, replaced);
    switch (outcome.kind) {
      case "delivered":
        return;
      case "dropped":
        this.logger.warn(`Sidecar no longer expects ${report.describe}; dropping it: ${errorMessage(outcome.error)}`);
        return;
      case "aborted":
        this.logger.warn(`Sidecar will rerun the turn of ${report.describe}: ${errorMessage(outcome.error)}`);
        return;
      case "stopped":
        this.logger.warn(
          `Gave up on ${report.describe}: its work item stream closed and the sidecar reruns it: ${errorMessage(
            outcome.error,
          )}`,
        );
        return;
      case "rejected":
        if (replaced === undefined) {
          this.logger.error(
            `Sidecar rejected ${report.describe}; reporting the task as failed (${outcome.errorType}): ${errorMessage(
              outcome.error,
            )}`,
          );
          const message = `The sidecar rejected the report of this task: ${errorMessage(outcome.error)}`;
          await this.deliverReport(report.failTask(outcome.errorType, message), stream, outcome);
          return;
        }
        // Nothing would report the task: rerun it rather than let the workflow wait in silence. A rejection that
        // lasts loops at the reconnect backoff, as the stream counts as failed from the first report's attempt.
        this.logger.warn(
          `Sidecar rejected ${report.describe} too; closing the work item stream so the work reruns: ${errorMessage(
            outcome.error,
          )}`,
        );
        this.closeStream(stream, replaced.firstAttemptAt);
        return;
      case "undelivered":
        this.logger.error(
          `Failed to deliver ${report.describe}; closing the work item stream: ${errorMessage(outcome.error)}`,
        );
        // The stream counts as failed from the first attempt at the work's first report.
        this.closeStream(stream, replaced?.firstAttemptAt ?? outcome.firstAttemptAt);
        return;
    }
  }

  /**
   * Sends a report, retrying a failure with backoff while the work item's completion token lets the sidecar
   * tell this attempt from a stale one. Without a token there is only one attempt.
   */
  private async sendReport(
    report: Report,
    stream: WorkItemStream,
    replaced?: { error: unknown },
  ): Promise<ReportOutcome> {
    const runSignal = this._runController?.signal;
    const stopped = () => runSignal?.aborted === true || stream.controller.signal.aborted;
    // A report that fails the task in place of a rejected one is the worker's own: once the stream has closed,
    // daprd reruns the work instead, and without a token this report could land on the rerun.
    if (replaced !== undefined && stopped()) return { kind: "stopped", error: replaced.error };
    const firstAttemptAt = now();
    const timeLeft = () => REPORT_RETRY_WINDOW_MS - (now() - firstAttemptAt);
    let backoff = REPORT_BACKOFF_INITIAL_MS;
    for (let attempt = 1; ; attempt++) {
      try {
        // Whole milliseconds: gRPC rejects a fractional grpc-timeout header.
        await report.send(Math.floor(Math.min(REPORT_ATTEMPT_TIMEOUT_MS, timeLeft())));
        return { kind: "delivered" };
      } catch (error: unknown) {
        const kind = classifyReportFailure(error, report.workflowTurn);
        if (kind === "rejected") {
          const errorType = isMessageSizeLimit(error) ? "ResultTooLarge" : "ReportRejected";
          return { kind, error, errorType, firstAttemptAt };
        }
        if (kind !== "retry") return { kind, error };
        if (stopped()) return { kind: "stopped", error };
        if (!report.completionToken) return { kind: "undelivered", error, firstAttemptAt };
        const wait = jittered(backoff);
        backoff = Math.min(backoff * 2, REPORT_BACKOFF_MAX_MS);
        if (timeLeft() - wait < REPORT_MIN_ATTEMPT_MS) return { kind: "undelivered", error, firstAttemptAt };
        this.logger.warn(`Retrying ${report.describe} (attempt ${attempt} failed): ${errorMessage(error)}`);
        await sleep(wait, runSignal, stream.controller.signal);
        if (stopped()) return { kind: "stopped", error };
        // The sleep ends late when the event loop was blocked.
        if (timeLeft() < REPORT_MIN_ATTEMPT_MS) return { kind: "undelivered", error, firstAttemptAt };
      }
    }
  }

  private supportsWorkflowPatches(): Promise<boolean> {
    this._patchSupport ??= this.metadataClient
      .getMetadata(create(GetMetadataRequestSchema), { timeoutMs: 10000 })
      .then((metadata) => {
        // A daprd built without a release version reports "edge"; it is built from the latest source.
        const edge = metadata.runtimeVersion.trim().toLowerCase() === "edge";
        const version = /^v?(\d+)\.(\d+)(?:\.|$|-)/.exec(metadata.runtimeVersion);
        const supported =
          edge ||
          (version !== null && (Number(version[1]) > 1 || (Number(version[1]) === 1 && Number(version[2]) >= 17)));
        if (!supported) {
          this.logger.warn(
            `Dapr runtime '${metadata.runtimeVersion}' does not support durable workflow patches; retaining legacy clock and GUID behavior.`,
          );
        }
        return supported;
      })
      .catch((error: unknown) => {
        if (
          error instanceof ConnectError &&
          (error.code === Code.Unimplemented || error.code === Code.PermissionDenied)
        ) {
          this.logger.warn(
            `Cannot determine workflow patch support: ${error.message}; retaining legacy clock and GUID behavior.`,
          );
          return false;
        }
        this._patchSupport = undefined;
        throw error;
      });
    return this._patchSupport;
  }

  private async executeOrchestrator(
    req: WorkflowRequest,
    completionToken: string,
    stream: WorkItemStream,
  ): Promise<void> {
    const instanceId = req.instanceId;

    if (!instanceId) {
      // Nothing can be completed or redelivered without an instance; aborting the stream would not help.
      this.logger.warn("Ignoring orchestrator work item without an instanceId");
      return;
    }

    // Only a new generation needs runtime capability discovery; committed histories select their own semantics.
    // A transient discovery failure propagates so the work item is redelivered rather than failed.
    const supportsPatches =
      req.pastEvents.length === 0 && req.newEvents.some((event) => event.eventType.case === "workflowStarted")
        ? await this.supportsWorkflowPatches()
        : true;
    let res: WorkflowResponse;

    try {
      const executor = new OrchestrationExecutor(this._registry, this.serializer, this.payloads, supportsPatches);
      // Restore context without emitting a span for every replayed workflow turn.
      const result = await context.with(getOrchestrationTraceContext([...req.pastEvents, ...req.newEvents]), () =>
        executor.execute(instanceId, req.pastEvents, req.newEvents, req.router, req.propagatedHistory),
      );

      res = create(WorkflowResponseSchema, {
        instanceId,
        actions: result.actions,
        version: result.version,
        customStatus: result.encodedCustomStatus,
        completionToken,
      });
    } catch (e: unknown) {
      if (e instanceof TransientWorkItemError) {
        // Leave the work item unacknowledged so the runtime redelivers it once the infrastructure recovers.
        throw e;
      }
      const error = toError(e);
      this.logger.error(`An error occurred while trying to execute instance '${instanceId}': ${error.message}`);

      const action = newCompleteWorkflowAction(-1, OrchestrationStatus.FAILED, undefined, newFailureDetails(error));

      res = create(WorkflowResponseSchema, {
        instanceId,
        actions: [action],
        completionToken,
      });
    }

    const report = (response: WorkflowResponse): Report => ({
      describe: `completion of instance '${instanceId}'`,
      completionToken,
      workflowTurn: true,
      // CompleteWorkflowTask only exists in Dapr >= 1.18; older runtimes route unknown
      // methods to the service-invocation proxy. CompleteOrchestratorTask works on all.
      send: (timeoutMs) => this.client.completeOrchestratorTask(response, { timeoutMs }),
      failTask: (errorType, errorMessage) =>
        report(
          create(WorkflowResponseSchema, {
            instanceId,
            completionToken,
            version: res.version,
            actions: [
              newCompleteWorkflowAction(
                -1,
                OrchestrationStatus.FAILED,
                undefined,
                create(TaskFailureDetailsSchema, { errorType, errorMessage }),
              ),
            ],
          }),
        ),
    });
    await this.deliverReport(report(res), stream);
  }

  private async executeActivity(req: ActivityRequest, completionToken: string, stream: WorkItemStream): Promise<void> {
    const instanceId = req.workflowInstance?.instanceId;

    if (!instanceId) {
      this.logger.warn(`Ignoring activity work item '${req.name}' without an orchestration instance id`);
      return;
    }

    const res = create(ActivityResponseSchema, {
      instanceId,
      taskId: req.taskId,
      completionToken,
    });

    try {
      const executor = new ActivityExecutor(this._registry, this.serializer, this.payloads);
      const result = await runWithActivityTrace(req.name, req.parentTraceContext, () =>
        executor.execute(instanceId, req.name, req.taskId, req.input, req.propagatedHistory, req.taskExecutionId),
      );

      res.result = result ?? undefined;
    } catch (e: unknown) {
      const error = toError(e);
      this.logger.error(`An error occurred while trying to execute activity '${req.name}': ${error.message}`);

      res.failureDetails = newFailureDetails(error);
    }

    const report = (response: ActivityResponse): Report => ({
      describe: `activity response for '${req.name}#${req.taskId}' of orchestration ID '${instanceId}'`,
      completionToken,
      workflowTurn: false,
      send: (timeoutMs) => this.client.completeActivityTask(response, { timeoutMs }),
      failTask: (errorType, errorMessage) =>
        report(
          create(ActivityResponseSchema, {
            instanceId,
            taskId: req.taskId,
            completionToken,
            failureDetails: create(TaskFailureDetailsSchema, { errorType, errorMessage }),
          }),
        ),
    });
    await this.deliverReport(report(res), stream);
  }

  async stop(): Promise<void> {
    if (!this._isRunning) {
      return;
    }

    if (!this._stopPromise) {
      this._stopPromise = this.stopInternal().finally(() => {
        this._isRunning = false;
        this._stopPromise = undefined;
      });
    }
    await this._stopPromise;
  }

  private async stopInternal(): Promise<void> {
    this._runController?.abort();
    this._isReady = false;
    this._rejectReady?.(new Error("The worker stopped before becoming ready."));
    this._resolveReady = undefined;
    this._rejectReady = undefined;
    this._workItemStream?.controller.abort();

    if (this._activeWorkItems > 0) {
      this.logger.debug(`Waiting for ${this._activeWorkItems} active work item(s) to complete before shutdown...`);
      const drainTimeout = new AbortController();
      await Promise.race([this.whenIdle(), sleep(DRAIN_TIMEOUT_MS, drainTimeout.signal)]);
      drainTimeout.abort();
    }

    if (this._activeWorkItems > 0) {
      this.logger.warn(
        `Shutdown timeout reached with ${this._activeWorkItems} work item(s) still active. Proceeding with shutdown.`,
      );
    }
  }

  private markReady(): void {
    this._isReady = true;
    this._resolveReady?.();
    this._resolveReady = undefined;
    this._rejectReady = undefined;
  }
}

/** Waits for ms, or until any of the signals aborts. */
function sleep(ms: number, ...signals: (AbortSignal | undefined)[]): Promise<void> {
  return new Promise((resolve) => {
    if (signals.some((signal) => signal?.aborted)) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      for (const signal of signals) signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    for (const signal of signals) signal?.addEventListener("abort", finish, { once: true });
  });
}
