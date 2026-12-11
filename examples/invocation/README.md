# Examples - Invocation

This example demonstrates how to use the Invocation API.

## Run

This example uses the SDK from this repository, so build it first. From the repository root, run `npm ci && npm run build`. Then make sure Dapr is initialized on your system with `dapr init`.

The steps below are validated in CI with [mechanical-markdown](https://github.com/dapr/mechanical-markdown). To run them all at once, run `mm.py README.md` from this folder.

Install the dependencies:

<!-- STEP
name: Install dependencies
-->

```bash
npm install
```

<!-- END_STEP -->

Run the example with Dapr. It starts a server with two `hello-world` endpoints, then calls them through Dapr's service invocation API:

<!-- STEP
name: Run the invocation example
expected_stdout_lines:
  - "Setting up invocation endpoints"
  - "Invoking endpoints"
  - 'Response to POST request: {"hello":"world received from POST"}'
  - 'Response to GET request: {"hello":"world received from GET"}'
output_match_mode: substring
background: true
sleep: 30
timeout_seconds: 60
-->

```bash
dapr run --app-id example-invocation --app-port 50051 --app-protocol http npm run start
```

<!-- END_STEP -->

You can also start it with the npm script `npm run start:dapr-http`.

The server keeps running after the calls. Stop it with:

<!-- STEP
name: Stop the invocation example
-->

```bash
dapr stop --app-id example-invocation
```

<!-- END_STEP -->

## Switch to gRPC

By default, the example uses HTTP. To use gRPC instead:

- Add `CommunicationProtocolEnum.GRPC` to the DaprClient object creation:

  ```typescript
  const client = new DaprClient(daprHost, process.env.DAPR_HTTP_PORT, CommunicationProtocolEnum.GRPC);
  ```

- To run:

  ```bash
  # Using dapr run
  dapr run --app-id example-invocation --app-port 50051 --app-protocol grpc npm run start

  # or, using npm script
  npm run start:dapr-grpc
  ```
