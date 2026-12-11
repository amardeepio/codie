import { useSyncExternalStore } from "react";
import { commentKey, type ReviewComment } from "./review";

interface Store {
  comments: ReviewComment[];
  listeners: Set<() => void>;
}

const stores = new Map<string, Store>();

function storeFor(workspace: string): Store {
  let store = stores.get(workspace);
  if (!store) {
    store = { comments: [], listeners: new Set() };
    stores.set(workspace, store);
  }
  return store;
}

function emit(store: Store): void {
  for (const listener of [...store.listeners]) {
    listener();
  }
}

export function getReviewComments(workspace: string): ReviewComment[] {
  return storeFor(workspace).comments;
}

export function subscribeReviewComments(workspace: string, listener: () => void): () => void {
  const store = storeFor(workspace);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

/** Shared review comments so the Changes pane and the editor stay in sync. */
export function useReviewComments(workspace: string): ReviewComment[] {
  return useSyncExternalStore(
    (listener) => subscribeReviewComments(workspace, listener),
    () => getReviewComments(workspace),
    () => getReviewComments(workspace),
  );
}

/** Adds or replaces one anchored comment; empty text removes it. */
export function setReviewComment(workspace: string, comment: ReviewComment): void {
  const store = storeFor(workspace);
  const key = commentKey(comment);
  const text = comment.text.trim();
  const rest = store.comments.filter((candidate) => commentKey(candidate) !== key);
  store.comments = text ? [...rest, { ...comment, text }] : rest;
  emit(store);
}

export function removeReviewComment(workspace: string, comment: ReviewComment): void {
  const store = storeFor(workspace);
  const key = commentKey(comment);
  const next = store.comments.filter((candidate) => commentKey(candidate) !== key);
  if (next.length !== store.comments.length) {
    store.comments = next;
    emit(store);
  }
}

export function clearReviewComments(workspace: string): void {
  const store = storeFor(workspace);
  if (store.comments.length > 0) {
    store.comments = [];
    emit(store);
  }
}
