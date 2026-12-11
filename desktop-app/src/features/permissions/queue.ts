import type { RpcPermissionRequest } from "../../lib/protocol";

/** Appends a request unless its id is already queued. */
export function enqueuePermission(
  queue: RpcPermissionRequest[],
  request: RpcPermissionRequest,
): RpcPermissionRequest[] {
  if (queue.some((item) => item.id === request.id)) {
    return queue;
  }
  return [...queue, request];
}

/** Removes one request from the queue. */
export function dequeuePermission(
  queue: RpcPermissionRequest[],
  id: string,
): RpcPermissionRequest[] {
  const next = queue.filter((item) => item.id !== id);
  return next.length === queue.length ? queue : next;
}

/** The request keyboard shortcuts act on. */
export function activePermission(
  queue: RpcPermissionRequest[],
): RpcPermissionRequest | null {
  return queue[0] ?? null;
}
