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

import type { PriorityLevel } from "../../proto/dapr/proto/durabletask/v1/orchestration_pb";

export interface DetachedWorkflowOptions {
  /** Allow reference inputs at a cross-app boundary; destination must support and access the store. */
  allowPayloadReferences?: boolean;
  /** Destination Dapr app ID. Omit to run in the calling application. */
  targetAppId?: string;
  /**
   * Priority level of the detached workflow. It has no parent to inherit from, so when omitted (or UNSPECIFIED) the
   * Dapr configuration decides.
   */
  priority?: PriorityLevel;
}
