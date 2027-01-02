/*
Copyright 2023 The Dapr Authors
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

import GRPCClientBinding from "../../../../src/implementation/Client/GRPCClient/binding";
import { InvokeBindingRequest } from "../../../../src/proto/dapr/proto/runtime/v1/binding_pb";

describe("grpc/binding", () => {
  describe("send should call invokeBinding with correct arguments", () => {
    const getMockClient = (requests: any[]) => {
      const mockInvokeBinding = async (req: InvokeBindingRequest) => {
        requests.push(req);
        return { data: new Uint8Array(), metadata: {} };
      };
      const mockClient = {
        getClient: () => {
          return { invokeBinding: mockInvokeBinding };
        },
      } as any;
      return mockClient;
    };

    it("should create the correct binding request", async () => {
      const requests: InvokeBindingRequest[] = [];
      const grpcClientBinding = new GRPCClientBinding(getMockClient(requests));
      await grpcClientBinding.send("my-binding", "create", { key: "value" }, { mKey: "mValue" });

      // Check the request
      expect(requests.length).toBe(1);
      const binding = requests[0];
      expect(binding.name).toBe("my-binding");
      expect(binding.operation).toBe("create");
      expect(binding.data).toStrictEqual(Buffer.from(JSON.stringify({ key: "value" })));
      expect(binding.metadata).toEqual({ mKey: "mValue" });
    });

    it.each([false, 0])("should preserve falsy binding payload %p", async (data) => {
      const requests: InvokeBindingRequest[] = [];
      const grpcClientBinding = new GRPCClientBinding(getMockClient(requests));
      await grpcClientBinding.send("my-binding", "create", data);
      expect(requests[0].data).toStrictEqual(Buffer.from(String(data)));
    });

    it("should serialize an empty string as zero bytes", async () => {
      const requests: InvokeBindingRequest[] = [];
      const grpcClientBinding = new GRPCClientBinding(getMockClient(requests));
      await grpcClientBinding.send("my-binding", "create", "");
      expect(requests[0].data.byteLength).toBe(0);
    });

    it.each([undefined, null])("should skip absent data %p", async (data) => {
      const requests: InvokeBindingRequest[] = [];
      const grpcClientBinding = new GRPCClientBinding(getMockClient(requests));
      await grpcClientBinding.send("my-binding", "create", data, { mKey: "mValue" });

      // Check the request
      expect(requests.length).toBe(1);
      const binding = requests[0];
      expect(binding.name).toBe("my-binding");
      expect(binding.operation).toBe("create");
      expect(binding.data.byteLength).toBe(0);
      expect(binding.metadata).toEqual({ mKey: "mValue" });
    });
  });
});
