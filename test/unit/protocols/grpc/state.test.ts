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

import GRPCClientState from "../../../../src/implementation/Client/GRPCClient/state";
import { ExecuteStateTransactionRequest } from "../../../../src/proto/dapr/proto/runtime/v1/state_pb";

describe("grpc/state", () => {
  const getMockClient = (requests: ExecuteStateTransactionRequest[]) => {
    return {
      options: {},
      getClient: () => {
        return {
          executeStateTransaction: async (req: ExecuteStateTransactionRequest) => {
            requests.push(req);
            return {};
          },
        };
      },
    } as any;
  };

  describe("transaction", () => {
    it.each([
      ["a string", "str", "str"],
      ["an object", { a: 1 }, '{"a":1}'],
      ["an array of numbers", [1, 2], "[1,2]"],
      ["an array of strings", ["x"], '["x"]'],
      ["a number", 5, "5"],
      ["zero", 0, "0"],
      ["true", true, "true"],
      ["false", false, "false"],
      ["null", null, "null"],
    ])("should store %s the same way as save()", async (_, value, expected) => {
      const requests: ExecuteStateTransactionRequest[] = [];
      const state = new GRPCClientState(getMockClient(requests));

      await state.transaction("statestore", [{ operation: "upsert", request: { key: "key", value } }]);

      expect(requests.length).toBe(1);
      expect(Buffer.from(requests[0].operations[0].request!.value).toString()).toBe(expected);
    });

    it("should send an empty value for a delete without a value", async () => {
      const requests: ExecuteStateTransactionRequest[] = [];
      const state = new GRPCClientState(getMockClient(requests));

      await state.transaction("statestore", [{ operation: "delete", request: { key: "key" } }]);

      expect(requests[0].operations[0].request!.value.length).toBe(0);
    });

    it("should send the value of the ETag", async () => {
      const requests: ExecuteStateTransactionRequest[] = [];
      const state = new GRPCClientState(getMockClient(requests));

      await state.transaction("statestore", [
        { operation: "upsert", request: { key: "key", value: "str", etag: { value: "7" } } },
      ]);

      expect(requests[0].operations[0].request!.etag?.value).toBe("7");
    });
  });
});
