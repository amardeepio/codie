import { describe, expect, it } from "vitest";
import type { RpcPermissionRequest } from "../../lib/protocol";
import {
  activePermission,
  dequeuePermission,
  enqueuePermission,
} from "./queue";

function request(id: string): RpcPermissionRequest {
  return {
    type: "permission_request",
    version: 2,
    id,
    tool_call_id: `call-${id}`,
    tool: "edit",
    arguments: { path: "a.rs", edits: [] },
    depth: 0,
  };
}

describe("permission queue", () => {
  it("appends requests in arrival order", () => {
    let queue: RpcPermissionRequest[] = [];
    queue = enqueuePermission(queue, request("p1"));
    queue = enqueuePermission(queue, request("p2"));
    expect(queue.map((item) => item.id)).toEqual(["p1", "p2"]);
    expect(activePermission(queue)?.id).toBe("p1");
  });

  it("ignores duplicate ids", () => {
    const queue = enqueuePermission([request("p1")], request("p1"));
    expect(queue).toHaveLength(1);
  });

  it("removes answered requests without touching the rest", () => {
    const queue = [request("p1"), request("p2")];
    expect(dequeuePermission(queue, "p1").map((item) => item.id)).toEqual(["p2"]);
    expect(dequeuePermission(queue, "missing")).toBe(queue);
  });
});
