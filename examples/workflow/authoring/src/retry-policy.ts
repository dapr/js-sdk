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

import { DaprWorkflowClient, RetryPolicy, WorkflowContext, WorkflowRuntime, WorkflowRuntimeStatus } from "@dapr/dapr";

const retryPolicy: RetryPolicy = {
  firstRetryInterval: 1,
  maxNumberOfAttempts: 6,
  backoffCoefficient: 2,
  maxRetryInterval: 3,
  retryTimeout: 8,
};

const simulatedFailure = "Notification service is unavailable";

function sendNotification(): never {
  console.log(`[${new Date().toISOString()}] sendNotification attempt`);
  throw new Error(simulatedFailure);
}

function* notifyWithRetry(ctx: WorkflowContext) {
  yield ctx.callActivity(sendNotification, undefined, { retryPolicy });
}

async function main() {
  const options = { daprHost: "127.0.0.1", daprPort: "50001" };
  const runtime = new WorkflowRuntime(options);
  const client = new DaprWorkflowClient(options);
  runtime.registerWorkflow(notifyWithRetry).registerActivity(sendNotification);

  try {
    await runtime.start();
    const id = await client.scheduleNewWorkflow(notifyWithRetry);
    const state = await client.waitForWorkflowCompletion(id, true, 30);
    const message = state?.workflowFailureDetails?.getErrorMessage();

    if (state?.runtimeStatus !== WorkflowRuntimeStatus.FAILED || !message?.includes(simulatedFailure)) {
      throw new Error(message ?? "Expected the workflow to fail with the simulated notification error");
    }

    console.log(`Workflow failed as expected after retries: ${message}`);
  } finally {
    await runtime.stop();
    await client.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
