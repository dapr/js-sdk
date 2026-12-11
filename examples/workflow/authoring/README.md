# Examples - Dapr Workflow

## Running

### Activity Sequence example

```bash
# Install
npm install

# Run the example
npm run start:dapr:activity-sequence
```

### Fan out/Fan in example

```bash
# Install
npm install

# Run the example
npm run start:dapr:fanout-fanin
```

### Human Interaction in example

```bash
# Install
npm install

# Run the example
npm run start:dapr:human-interaction
```

### Compensation example

Shows the compensation (saga) pattern. The workflow books a flight, a hotel and a car. Each successful booking registers a matching cancellation. Booking the car fails on purpose, so the workflow catches the failed activity and runs the registered cancellations in reverse order (hotel, then flight), retrying each one with a retry policy.

```bash
# Install
npm install

# Run the example
npm run start:dapr:compensation
```

The workflow completes with `"Trip booking failed, compensation applied"`. For the same pattern in other SDKs, see the [Java compensation example](https://github.com/dapr/java-sdk/tree/master/examples/src/main/java/io/dapr/examples/workflows/compensation) and the [workflow patterns docs](https://docs.dapr.io/developing-applications/building-blocks/workflow/workflow-patterns/#compensation).

### Retry Policy example

The [retry policy example](src/retry-policy.ts) passes `{ retryPolicy }` as the third argument to `ctx.callActivity()`. The activity deliberately throws on every invocation and logs a timestamp so you can see when each retry runs.

Use a self-hosted Dapr 1.19 or later environment with Redis, placement, and scheduler running. The default `dapr init` setup provides these. Run the following commands from the repository root.

```bash
# From the repository root
npm ci
npm run build
cd examples/workflow/authoring
npm install
npm run start:dapr:retry-policy
```

| Setting | Example value | Effect |
| --- | --- | --- |
| `firstRetryInterval` | `1` | Wait one second after the initial failure before retrying. |
| `maxNumberOfAttempts` | `6` | Allow up to six total attempts, including the initial call. |
| `backoffCoefficient` | `2` | Double the delay after each failure. Omit this setting for a constant delay. |
| `maxRetryInterval` | `3` | Cap the delay between attempts at three seconds. |
| `retryTimeout` | `8` | Skip any retry that would be scheduled more than eight seconds after the initial attempt began. An attempt already running can finish. |

All interval and timeout values are in seconds. With this policy, expect the initial attempt followed by retries roughly one, two, and three seconds apart. The next three-second delay would put the following attempt outside the eight-second window, so the workflow fails with the simulated error. To see the attempt limit take effect, change `retryTimeout` to `20` and run again. The activity stops after six total attempts.
