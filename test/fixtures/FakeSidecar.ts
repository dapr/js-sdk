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

import * as http2 from "http2";
import * as net from "net";
import type { AddressInfo } from "net";
import { create } from "@bufbuild/protobuf";
import { EmptySchema } from "@bufbuild/protobuf/wkt";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import {
  TaskHubSidecarService,
  CompleteTaskResponseSchema,
  type ActivityResponse,
  type GetWorkItemsRequest,
  type WorkflowResponse,
  type WorkItem,
} from "../../src/proto/dapr/proto/durabletask/v1/orchestrator_service_pb";
import { Dapr } from "../../src/proto/dapr/proto/runtime/v1/dapr_pb";
import { GetMetadataResponseSchema } from "../../src/proto/dapr/proto/runtime/v1/metadata_pb";

/** A report as the sidecar received it. */
export interface ReceivedReport<T> {
  readonly message: T;
  /** The deadline the worker gave the call, in milliseconds. */
  readonly timeoutMs: number | undefined;
  readonly at: number;
}

/** How the sidecar answers a report: throw to fail it. */
export type Answer<T> = (report: ReceivedReport<T>, signal: AbortSignal) => Promise<void> | void;

/** A GetWorkItems stream the sidecar holds open for the worker. */
export class FakeWorkItemsStream {
  private readonly items: WorkItem[] = [];
  private ended = false;
  private wake?: () => void;
  closedByWorker = false;
  closedAt?: number;

  constructor(readonly request: GetWorkItemsRequest, readonly openedAt: number) {}

  push(...items: WorkItem[]): void {
    this.items.push(...items);
    this.wake?.();
  }

  /** The sidecar ends the stream, as a restarting daprd does. */
  end(): void {
    this.ended = true;
    this.wake?.();
  }

  get closed(): boolean {
    return this.ended || this.closedByWorker;
  }

  async *serve(signal: AbortSignal): AsyncGenerator<WorkItem> {
    signal.addEventListener("abort", () => {
      this.closedByWorker = true;
      this.closedAt = Date.now();
      this.end();
    });
    try {
      while (true) {
        const next = this.items.shift();
        if (next) {
          yield next;
          continue;
        }
        if (this.ended) return;
        await new Promise<void>((resolve) => (this.wake = resolve));
        this.wake = undefined;
      }
    } finally {
      this.closedAt ??= Date.now();
    }
  }
}

/**
 * A sidecar serving the task hub over real gRPC on a local port. Tests drive its work-item streams and decide
 * how it answers each report.
 */
export class FakeSidecar {
  readonly streams: FakeWorkItemsStream[] = [];
  readonly activityReports: ReceivedReport<ActivityResponse>[] = [];
  readonly workflowReports: ReceivedReport<WorkflowResponse>[] = [];
  /** When the worker said hello, which it does first on each (re)connect. */
  readonly hellos: number[] = [];
  answerActivity: Answer<ActivityResponse> = () => undefined;
  answerWorkflow: Answer<WorkflowResponse> = () => undefined;
  /** How the sidecar answers the n-th hello (1-based): throw to fail it, or never settle to hang. */
  answerHello: (n: number, signal: AbortSignal) => Promise<void> | void = () => undefined;
  address = "";
  private proxy?: FreezableProxy;
  private readonly server: http2.Http2Server;
  private readonly sessions = new Set<http2.ServerHttp2Session>();

  private constructor() {
    const handler = connectNodeAdapter({
      routes: (router) => {
        router.service(TaskHubSidecarService, {
          hello: async (_request, ctx) => {
            this.hellos.push(Date.now());
            await this.answerHello(this.hellos.length, ctx.signal);
            return create(EmptySchema);
          },
          getWorkItems: (request, ctx) => this.openStream(request, ctx.signal),
          completeActivityTask: async (message, ctx) => {
            await this.answerActivity(this.receive(this.activityReports, message, ctx.timeoutMs()), ctx.signal);
            return create(CompleteTaskResponseSchema);
          },
          completeOrchestratorTask: async (message, ctx) => {
            await this.answerWorkflow(this.receive(this.workflowReports, message, ctx.timeoutMs()), ctx.signal);
            return create(CompleteTaskResponseSchema);
          },
        });
        router.service(Dapr, {
          getMetadata: () => create(GetMetadataResponseSchema, { runtimeVersion: "1.18.0" }),
        });
      },
    });
    this.server = http2.createServer(handler);
    this.server.on("session", (session) => {
      this.sessions.add(session);
      session.on("close", () => this.sessions.delete(session));
    });
  }

  /** With proxy, the worker connects through a TCP proxy whose connections can be frozen. */
  static async start(options: { proxy?: boolean } = {}): Promise<FakeSidecar> {
    const sidecar = new FakeSidecar();
    await new Promise<void>((resolve) => sidecar.server.listen(0, "127.0.0.1", resolve));
    let port = (sidecar.server.address() as AddressInfo).port;
    if (options.proxy) {
      sidecar.proxy = await FreezableProxy.start(port);
      port = sidecar.proxy.port;
    }
    sidecar.address = `127.0.0.1:${port}`;
    return sidecar;
  }

  /** Every connection open now goes half-open: nothing passes either way, and neither end is told. */
  freezeConnections(): void {
    if (!this.proxy) throw new Error("the sidecar was started without a proxy");
    this.proxy.freeze();
  }

  async stop(): Promise<void> {
    for (const stream of this.streams) stream.end();
    this.proxy?.close();
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    for (const session of this.sessions) session.destroy();
    await closed;
  }

  /** Hands the worker a work item on the given stream (1-based, in the order the worker opened them). */
  deliver(stream: number, item: WorkItem): void {
    this.streams[stream - 1].push(item);
  }

  private openStream(request: GetWorkItemsRequest, signal: AbortSignal): AsyncGenerator<WorkItem> {
    const stream = new FakeWorkItemsStream(request, Date.now());
    this.streams.push(stream);
    return stream.serve(signal);
  }

  private receive<T>(reports: ReceivedReport<T>[], message: T, timeoutMs: number | undefined): ReceivedReport<T> {
    const report = { message, timeoutMs, at: Date.now() };
    reports.push(report);
    return report;
  }
}

/** A TCP proxy that can stop passing data on its open connections without closing them. */
class FreezableProxy {
  private readonly pairs = new Set<[net.Socket, net.Socket]>();
  private readonly server: net.Server;
  port = 0;

  private constructor(targetPort: number) {
    this.server = net.createServer((client) => {
      const upstream = net.connect(targetPort, "127.0.0.1");
      client.setNoDelay(true);
      upstream.setNoDelay(true);
      const pair: [net.Socket, net.Socket] = [client, upstream];
      this.pairs.add(pair);
      const close = () => {
        this.pairs.delete(pair);
        client.destroy();
        upstream.destroy();
      };
      client.on("error", close).on("close", close);
      upstream.on("error", close).on("close", close);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  }

  static async start(targetPort: number): Promise<FreezableProxy> {
    const proxy = new FreezableProxy(targetPort);
    await new Promise<void>((resolve) => proxy.server.listen(0, "127.0.0.1", resolve));
    proxy.port = (proxy.server.address() as AddressInfo).port;
    return proxy;
  }

  freeze(): void {
    for (const [client, upstream] of this.pairs) {
      client.unpipe(upstream);
      upstream.unpipe(client);
      client.pause();
      upstream.pause();
    }
  }

  close(): void {
    for (const [client, upstream] of this.pairs) {
      client.destroy();
      upstream.destroy();
    }
    this.server.close();
  }
}

/**
 * Runs the event loop until the condition holds. Real I/O needs real turns of the loop, which fake timers do
 * not give, so this spins on setImmediate (keep it unfaked).
 */
export async function waitFor(condition: () => boolean, what = "condition"): Promise<void> {
  for (let i = 0; i < 5000; i++) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Runs the event loop for a while so that anything about to happen over the wire has happened. */
export async function settleIo(rounds = 50): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Advances the fake clock in small steps, letting I/O settle after each, so that what the worker does over the
 * wire happens at the fake time it would have. Stops early once the condition holds. A message sent between
 * two steps arrives at the time of the later one, so expected times should be multiples of the step.
 */
export async function advance(ms: number, until: () => boolean = () => false, stepMs = 50): Promise<void> {
  await settleIo();
  for (let elapsed = 0; elapsed < ms && !until(); elapsed += stepMs) {
    await jest.advanceTimersByTimeAsync(Math.min(stepMs, ms - elapsed));
    await settleIo();
  }
}
