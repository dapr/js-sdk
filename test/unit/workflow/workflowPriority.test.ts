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

import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { DaprWorkflowClient, PriorityLevel, WorkflowContext } from "../../../src";
import {
  WorkflowActionSchema,
  type WorkflowAction,
} from "../../../src/proto/dapr/proto/durabletask/v1/orchestrator_actions_pb";
import { OrchestrationRuntimeContext, TaskHubClient } from "../../../src/workflow/engine";

const mockClient = {
  startInstance: jest.fn(),
};

jest.mock("@connectrpc/connect", () => ({
  ...jest.requireActual("@connectrpc/connect"),
  createClient: () => mockClient,
}));

const levels = [
  PriorityLevel.BACKGROUND,
  PriorityLevel.LOW,
  PriorityLevel.NORMAL,
  PriorityLevel.HIGH,
  PriorityLevel.CRITICAL,
];

const invalidLevels = [99, -1, 2.5, "HIGH", NaN] as unknown as PriorityLevel[];

function sentPriority(action: WorkflowAction) {
  const decoded = fromBinary(WorkflowActionSchema, toBinary(WorkflowActionSchema, action));
  switch (decoded.workflowActionType.case) {
    case "scheduleTask":
    case "createChildWorkflow":
    case "createDetachedWorkflow":
      return decoded.workflowActionType.value.priority;
    default:
      throw new Error(`unexpected action ${decoded.workflowActionType.case}`);
  }
}

describe("workflow call priority", () => {
  it.each(levels)("sends level %s on activity, child and detached workflow actions", (priority) => {
    const context = new OrchestrationRuntimeContext("parent");
    const workflow = new WorkflowContext(context);
    workflow.callActivity("activity", undefined, { priority });
    workflow.callChildWorkflow("child", undefined, "child-id", { priority });
    workflow.callSubWorkflow("child", undefined, "sub-id", { priority });
    workflow.scheduleNewDetachedWorkflow("detached", undefined, "detached-id", undefined, { priority });

    const actions = context.getActions();
    expect(actions.map((action) => action.workflowActionType.case)).toEqual([
      "scheduleTask",
      "createChildWorkflow",
      "createChildWorkflow",
      "createDetachedWorkflow",
    ]);
    for (const action of actions) {
      expect(sentPriority(action)?.priorityLevel).toBe(priority);
    }
  });

  it.each([undefined, PriorityLevel.UNSPECIFIED])(
    "sends no priority for %s, so the runtime's rule applies",
    (priority) => {
      const context = new OrchestrationRuntimeContext("parent");
      context.callActivity("activity", undefined, { priority });
      context.callSubOrchestrator("child", undefined, "child-id", { priority });
      context.scheduleNewDetachedWorkflow("detached", undefined, "detached-id", undefined, { priority });
      context.callActivity("legacy");

      for (const action of context.getActions()) {
        expect(sentPriority(action)).toBeUndefined();
      }
    },
  );

  it.each(invalidLevels)("rejects level %p before allocating a task", (priority) => {
    const context = new OrchestrationRuntimeContext("parent");
    expect(() => context.callActivity("activity", undefined, { priority })).toThrow(RangeError);
    expect(() => context.callSubOrchestrator("child", undefined, undefined, { priority })).toThrow(
      "priority must be a valid PriorityLevel",
    );
    expect(() =>
      context.scheduleNewDetachedWorkflow("detached", undefined, "detached-id", undefined, { priority }),
    ).toThrow(RangeError);
    expect(context.getActions()).toHaveLength(0);

    context.callActivity("next");
    expect(context.getActions()[0].id).toBe(1);
  });

  it.each(["activity", "child"])("keeps the level on every %s retry", (kind) => {
    const context = new OrchestrationRuntimeContext("parent");
    const options = {
      priority: PriorityLevel.HIGH,
      retryPolicy: { firstRetryInterval: 1, maxNumberOfAttempts: 2 },
    };
    if (kind === "activity") context.callActivity("work", undefined, options);
    else context.callSubOrchestrator("work", undefined, "child", options);
    options.priority = PriorityLevel.LOW;

    context._pendingActions = {};
    context._pendingTasks[1].fail("retry");
    context._pendingActions = {};
    context._pendingTasks[2].complete(undefined);
    const retry = context.getActions()[0];
    expect(retry.id).toBe(3);
    expect(sentPriority(retry)?.priorityLevel).toBe(PriorityLevel.HIGH);
  });
});

describe("workflow start priority", () => {
  const { startInstance } = mockClient;

  beforeEach(() => {
    jest.resetAllMocks();
    startInstance.mockResolvedValue({ instanceId: "id" });
  });

  it("sends the start level only when one is given", async () => {
    const client = new TaskHubClient("localhost:50001");
    await client.scheduleNewOrchestration(
      "workflow",
      undefined,
      "a",
      undefined,
      undefined,
      undefined,
      PriorityLevel.CRITICAL,
    );
    await client.scheduleNewOrchestration(
      "workflow",
      undefined,
      "b",
      undefined,
      undefined,
      undefined,
      PriorityLevel.UNSPECIFIED,
    );
    await client.scheduleNewOrchestration("workflow", undefined, "c");

    const requests = startInstance.mock.calls.map((call) => call[0]);
    expect(requests[0].priority?.priorityLevel).toBe(PriorityLevel.CRITICAL);
    expect(requests[1].priority).toBeUndefined();
    expect(requests[2].priority).toBeUndefined();
  });

  it("forwards the level from DaprWorkflowClient next to the ordering", async () => {
    const client = new DaprWorkflowClient({ daprHost: "localhost", daprPort: "50001" });
    await client.scheduleNewWorkflow(
      "workflow",
      { order: 1 },
      "id",
      undefined,
      undefined,
      { key: "orders" },
      PriorityLevel.LOW,
    );

    const request = startInstance.mock.calls[0][0];
    expect(request.priority?.priorityLevel).toBe(PriorityLevel.LOW);
    expect(request.ordering?.key).toBe("orders");
  });

  it.each(invalidLevels)("rejects start level %p without calling the runtime", async (priority) => {
    const client = new TaskHubClient("localhost:50001");
    await expect(
      client.scheduleNewOrchestration("workflow", { order: 1 }, "id", undefined, undefined, undefined, priority),
    ).rejects.toThrow(RangeError);
    expect(startInstance).not.toHaveBeenCalled();
  });
});
