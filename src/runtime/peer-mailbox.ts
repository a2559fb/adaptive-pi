import { randomUUID } from "node:crypto";
import { CancelledError, ControlConflictError, PermissionError, RuntimeError, TimeoutError } from "../errors.ts";
import { accountingEvents, type TraceEvent } from "../telemetry/trace.ts";

export type PeerCommunicationMode =
  | "none"
  | "terminal_only"
  | "bidirectional"
  | "root_star"
  | "all_directed";

export type PeerRole = "root" | "peer";
export type PeerStatus = "running" | "completed" | "failed" | "timeout" | "cancelled" | "revoked";
export type PeerChannelCapability = "send" | "wait" | "terminal";

export interface PeerMember {
  peerId: string;
  taskId: string;
  role: PeerRole;
  status: PeerStatus;
  resourceId: string;
  provider: string;
  controlVersion: number;
  snapshot?: string;
  startedAt: number;
  endedAt?: number;
}

export interface VisiblePeerInfo {
  peerId: string;
  role: PeerRole;
  status: PeerStatus;
  resourceId: string;
  channels: PeerChannelCapability[];
}

export interface PeerMessage {
  kind: "peer_message";
  taskId: string;
  messageId: string;
  clientMessageId?: string;
  from: string;
  to: string;
  sequence: number;
  controlVersion: number;
  snapshot?: string;
  text: string;
  refs: string[];
  enqueuedAt: number;
  deliveredAt?: number;
  status: "enqueued" | "delivered" | "expired" | "revoked" | "rejected";
}

export interface SendPeerMessageInput {
  taskId: string;
  fromPeerId: string;
  toPeerId: string;
  text: string;
  refs?: readonly string[];
  clientMessageId?: string;
  snapshot?: string;
  controlVersion?: number;
}

export interface SendPeerMessageResult {
  messageId: string;
  sequence: number;
  to: string;
  status: "enqueued" | "deduplicated";
  enqueuedAt: number;
}

export interface WaitPeerMessagesResult {
  messages: PeerMessage[];
  cursor: number;
  reason: "messages" | "terminal" | "timeout" | "cancelled" | "revoked";
  waitMs: number;
}

export interface PrivatePeerArtifact {
  refId: string;
  taskId: string;
  ownerPeerId: string;
  content: string;
  published: boolean;
  allowedProviders?: string[];
  createdAt: number;
  publishedAt?: number;
}

export interface PeerMailboxOptions {
  communicationMode?: PeerCommunicationMode;
  allowCrossProviderFreeText?: boolean;
  now?: () => number;
  getRemainingDeadlineMs?: (taskId: string) => number | undefined;
  validateRef?: (ref: string, from: PeerMember, to: PeerMember) => boolean;
  onTraceEvent?: (event: TraceEvent) => void;
}

interface WaiterEntry {
  resolve: (reason: "messages" | "terminal" | "cancelled" | "revoked") => void;
}

interface TaskMailboxState {
  taskId: string;
  controlVersion: number;
  members: Map<string, PeerMember>;
  inboxes: Map<string, PeerMessage[]>;
  nextSeq: Map<string, number>;
  cursors: Map<string, number>;
  dedupIndex: Map<string, { messageId: string; sequence: number; enqueuedAt: number }>;
  waiters: Map<string, Set<WaiterEntry>>;
  privateArtifacts: Map<string, PrivatePeerArtifact>;
}

/**
 * Bounded, task-scoped, ACL-enforced peer mailbox coordinator (Adaptive Pi v1.1 §2.2).
 *
 * Enforces:
 * - Host-bound sender identity (models never spoof `fromPeerId` or `taskId`)
 * - Topology ACL (`none`, `terminal_only`, `bidirectional`, `root_star`, `all_directed`)
 * - Cross-task isolation (guessing peer IDs from another task is rejected cleanly)
 * - Cross-provider free-text guard (disabled by default; refs re-checked on send and read)
 * - Idempotent `(taskId, fromPeerId, clientMessageId)` deduplication
 * - Shared per-recipient inbox cursor across `wait_messages` and post-tool auto-delivery
 * - Control-version sealing (stale versions cannot send/receive after handoff)
 * - Private peer artifact isolation until explicit terminal publication
 */
export class PeerMailboxCoordinator {
  readonly communicationMode: PeerCommunicationMode;
  readonly allowCrossProviderFreeText: boolean;
  readonly #now: () => number;
  readonly #getRemainingDeadlineMs?: (taskId: string) => number | undefined;
  readonly #validateRef?: (ref: string, from: PeerMember, to: PeerMember) => boolean;
  readonly #onTraceEvent?: (event: TraceEvent) => void;
  readonly #tasks = new Map<string, TaskMailboxState>();
  readonly #startEpoch: number;

  constructor(options: PeerMailboxOptions = {}) {
    this.communicationMode = options.communicationMode ?? "none";
    this.allowCrossProviderFreeText = options.allowCrossProviderFreeText ?? false;
    this.#now = options.now ?? Date.now;
    this.#startEpoch = this.#now();
    if (options.getRemainingDeadlineMs) this.#getRemainingDeadlineMs = options.getRemainingDeadlineMs;
    if (options.validateRef) this.#validateRef = options.validateRef;
    if (options.onTraceEvent) this.#onTraceEvent = options.onTraceEvent;
  }

  #ensureTask(taskId: string, controlVersion = 1): TaskMailboxState {
    let state = this.#tasks.get(taskId);
    if (!state) {
      state = {
        taskId,
        controlVersion,
        members: new Map(),
        inboxes: new Map(),
        nextSeq: new Map(),
        cursors: new Map(),
        dedupIndex: new Map(),
        waiters: new Map(),
        privateArtifacts: new Map(),
      };
      this.#tasks.set(taskId, state);
    }
    return state;
  }

  #monotonicMs(): number {
    return Math.max(0, this.#now() - this.#startEpoch);
  }

  #emit(
    taskId: string,
    peerId: string,
    controlVersion: number,
    type: TraceEvent["type"],
    status: TraceEvent["status"],
    metadata: Record<string, unknown>,
    resourceId?: string,
  ): void {
    const now = this.#now();
    const eventId = randomUUID();
    this.#onTraceEvent?.({
      traceId: taskId,
      spanId: eventId,
      taskId,
      agentId: peerId,
      ...(resourceId === undefined ? {} : { resourceId }),
      type,
      startedAt: now,
      endedAt: now,
      status,
      metadata: {
        eventId,
        peerId,
        controlVersion,
        monotonicMs: this.#monotonicMs(),
        ...metadata,
      },
    });
  }

  recordPeerRequest(taskId: string, peerId: string, accepted: boolean, audit: Record<string, unknown>): void {
    const member = this.#tasks.get(taskId)?.members.get(peerId);
    if (!member) throw new PermissionError("Unknown peer");
    this.#emit(taskId, peerId, member.controlVersion, "peer_request", accepted ? "started" : "rejected",
      { ...audit, sample: "before_provider_request" }, member.resourceId);
  }

  /** Record only measured work. A session's lifetime also includes queueing and waits. */
  startActivity(taskId: string, peerId: string, kind: "request" | "tool"): () => void {
    const member = this.#tasks.get(taskId)?.members.get(peerId);
    if (!member || member.status !== "running") throw new PermissionError("Inactive peer");
    const startedAt = this.#now();
    const { resourceId, controlVersion } = member;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.#emit(taskId, peerId, controlVersion, "peer_activity", "completed",
        { event: kind, activityStartedAt: startedAt }, resourceId);
    };
  }

  registerMember(input: {
    taskId: string;
    peerId: string;
    role: PeerRole;
    resourceId: string;
    provider: string;
    controlVersion?: number;
    snapshot?: string;
  }): PeerMember {
    const task = this.#ensureTask(input.taskId, input.controlVersion ?? 1);
    if (input.role === "root" && [...task.members.values()].some(m => m.role === "root")) {
      throw new ControlConflictError("Task already has a root controller");
    }
    if (task.members.has(input.peerId) || (input.controlVersion ?? task.controlVersion) !== task.controlVersion) {
      throw new ControlConflictError("Duplicate peer or stale control version");
    }
    const member: PeerMember = {
      peerId: input.peerId,
      taskId: input.taskId,
      role: input.role,
      status: "running",
      resourceId: input.resourceId,
      provider: input.provider,
      controlVersion: input.controlVersion ?? task.controlVersion,
      ...(input.snapshot === undefined ? {} : { snapshot: input.snapshot }),
      startedAt: this.#now(),
    };
    task.members.set(member.peerId, member);
    if (!task.inboxes.has(member.peerId)) task.inboxes.set(member.peerId, []);
    if (!task.nextSeq.has(member.peerId)) task.nextSeq.set(member.peerId, 1);
    if (!task.cursors.has(member.peerId)) task.cursors.set(member.peerId, 0);
    if (!task.waiters.has(member.peerId)) task.waiters.set(member.peerId, new Set());
    try {
      this.#emit(
        task.taskId,
        member.peerId,
        member.controlVersion,
        "peer_lifecycle",
        "running",
        { event: "member_registered", role: member.role, provider: member.provider, snapshot: member.snapshot ?? null },
        member.resourceId,
      );
    } catch (error) {
      task.members.delete(member.peerId);
      task.inboxes.delete(member.peerId);
      task.nextSeq.delete(member.peerId);
      task.cursors.delete(member.peerId);
      task.waiters.delete(member.peerId);
      throw error;
    }
    return structuredClone(member);
  }

  updateMemberStatus(taskId: string, peerId: string, status: PeerStatus, reason?: string): void {
    const task = this.#tasks.get(taskId);
    if (!task) return;
    const member = task.members.get(peerId);
    if (!member || member.status !== "running") return;
    member.status = status;
    if (status !== "running") {
      member.endedAt = this.#now();
      this.#emit(
        taskId,
        peerId,
        member.controlVersion,
        "peer_lifecycle",
        status === "completed" ? "completed" : status === "timeout" ? "timeout" : status === "cancelled" ? "cancelled" : "failed",
        { event: "member_terminated", peerStatus: status, ...(reason ? { reason } : {}) },
        member.resourceId,
      );
      // Wake self waiters AND check if all other peers are terminal for remaining waiters
      this.#wakeWaiters(task, peerId, status === "revoked" ? "revoked" : status === "cancelled" ? "cancelled" : "terminal");
      for (const other of task.members.values()) {
        if (other.peerId !== peerId && other.status === "running") {
          const hasOtherActive = this.#hasAnyOtherActiveReachablePeer(task, other);
          if (!hasOtherActive) {
            this.#wakeWaiters(task, other.peerId, "terminal");
          }
        }
      }
    }
  }

  revokeMember(taskId: string, peerId: string, reason = "permission_revoked"): void {
    const task = this.#tasks.get(taskId);
    if (!task) return;
    const member = task.members.get(peerId);
    if (!member) return;
    member.status = "revoked";
    member.endedAt = this.#now();
    // Mark any undelivered messages for or from this peer as revoked
    for (const inbox of task.inboxes.values()) {
      for (const msg of inbox) {
        if (msg.status !== "enqueued" || (msg.from !== peerId && msg.to !== peerId)) continue;
        msg.status = "revoked";
        this.#emit(taskId, msg.to, task.controlVersion, "peer_message", "cancelled",
          { event: "message_revoked", messageId: msg.messageId });
      }
    }
    for (const other of task.members.values()) {
      if (other.status === "running" && !this.#hasAnyOtherActiveReachablePeer(task, other)) {
        this.#wakeWaiters(task, other.peerId, "terminal");
      }
    }
    this.#emit(
      taskId,
      peerId,
      member.controlVersion,
      "peer_lifecycle",
      "cancelled",
      { event: "member_revoked", reason },
      member.resourceId,
    );
    this.#wakeWaiters(task, peerId, "revoked");
  }

  advanceControlVersion(
    taskId: string,
    newControlVersion: number,
    options?: { rootResourceId?: string; rootProvider?: string },
  ): void {
    const task = this.#ensureTask(taskId, newControlVersion);
    const prev = task.controlVersion;
    if (newControlVersion <= prev) return;
    task.controlVersion = newControlVersion;
    const root = task.members.get("root");
    if (root && root.status === "running") {
      root.controlVersion = newControlVersion;
      if (options?.rootResourceId) root.resourceId = options.rootResourceId;
      if (options?.rootProvider) root.provider = options.rootProvider;
    }
    // Expire undelivered messages from prior control versions so old peers cannot inject late mail
    for (const [peerId, inbox] of task.inboxes.entries()) {
      for (const msg of inbox) {
        if (msg.status === "enqueued" && msg.controlVersion < newControlVersion) {
          msg.status = "expired";
          this.#emit(
            taskId,
            peerId,
            newControlVersion,
            "peer_message",
            "cancelled",
            { event: "message_expired", messageId: msg.messageId, oldControlVersion: msg.controlVersion, prevControlVersion: prev },
          );
        }
      }
      this.#wakeWaiters(task, peerId, "cancelled");
    }
  }

  listPeers(taskId: string, callerPeerId: string): VisiblePeerInfo[] {
    const task = this.#tasks.get(taskId);
    if (!task) return [];
    const caller = task.members.get(callerPeerId);
    if (!caller || caller.status === "revoked") {
      throw new PermissionError(`Peer '${callerPeerId}' is not authorized in task '${taskId}'`);
    }
    if (caller.controlVersion !== task.controlVersion || caller.status !== "running") {
      throw new PermissionError("Inactive or stale peer");
    }
    const visible: VisiblePeerInfo[] = [];
    for (const member of task.members.values()) {
      if (member.controlVersion !== task.controlVersion || member.status === "revoked") continue;
      if (member.peerId === callerPeerId) {
        visible.push({
          peerId: member.peerId,
          role: member.role,
          status: member.status,
          resourceId: member.resourceId,
          channels: [],
        });
        continue;
      }
      if (this.communicationMode === "none") continue;
      if (this.communicationMode === "terminal_only") {
        // Only root sees child terminal channel; peers do not see sibling channels
        if (caller.role === "root" || member.role === "root") {
          visible.push({
            peerId: member.peerId,
            role: member.role,
            status: member.status,
            resourceId: member.resourceId,
            channels: ["terminal"],
          });
        }
        continue;
      }
      if (this.communicationMode === "bidirectional" || this.communicationMode === "root_star") {
        if (caller.role === "root" || member.role === "root") {
          visible.push({
            peerId: member.peerId,
            role: member.role,
            status: member.status,
            resourceId: member.resourceId,
            channels: ["send", "wait", "terminal"],
          });
        }
        continue;
      }
      // all_directed: every member in same task can message every other member directly
      visible.push({
        peerId: member.peerId,
        role: member.role,
        status: member.status,
        resourceId: member.resourceId,
        channels: ["send", "wait", "terminal"],
      });
    }
    return visible;
  }

  #refAllowed(task: TaskMailboxState, ref: string, from: PeerMember, to: PeerMember): boolean {
    const art = task.privateArtifacts.get(ref);
    if (!art) return this.#validateRef?.(ref, from, to) === true;
    return art.published && task.members.get(art.ownerPeerId)?.status !== "revoked" &&
      (!art.allowedProviders || (art.allowedProviders.includes(from.provider) && art.allowedProviders.includes(to.provider)));
  }

  sendMessage(input: SendPeerMessageInput): SendPeerMessageResult {
    const task = this.#tasks.get(input.taskId);
    if (!task) {
      throw new PermissionError(`Task '${input.taskId}' does not exist or is unauthorized`);
    }
    const from = task.members.get(input.fromPeerId);
    if (!from || from.status === "revoked") {
      this.#reject(task, input.fromPeerId, input.toPeerId, "sender_unauthorized");
      throw new PermissionError(`Sender '${input.fromPeerId}' is not authorized in task '${input.taskId}'`);
    }
    if (from.status !== "running") {
      this.#reject(task, input.fromPeerId, input.toPeerId, "sender_not_running");
      throw new ControlConflictError(`Sender '${input.fromPeerId}' is not running (${from.status})`);
    }
    const effectiveVersion = input.controlVersion ?? from.controlVersion;
    if (this.#getRemainingDeadlineMs?.(input.taskId) === 0) throw new TimeoutError(0);
    if (from.controlVersion !== task.controlVersion || effectiveVersion !== task.controlVersion) {
      this.#reject(task, input.fromPeerId, input.toPeerId, "stale_control_version");
      throw new ControlConflictError(
        `Stale controlVersion ${effectiveVersion} (active ${task.controlVersion}) cannot send peer messages`,
      );
    }

    if (this.communicationMode === "none" || this.communicationMode === "terminal_only") {
      this.#reject(task, input.fromPeerId, input.toPeerId, "mid_run_communication_disabled");
      throw new PermissionError(`Mid-run peer messaging is disabled in mode '${this.communicationMode}'`);
    }

    if (input.fromPeerId === input.toPeerId) {
      this.#reject(task, input.fromPeerId, input.toPeerId, "self_send_disallowed");
      throw new RuntimeError("invalid_argument", "Cannot send peer message to self");
    }

    const to = task.members.get(input.toPeerId);
    if (!to) {
      this.#reject(task, input.fromPeerId, input.toPeerId, "recipient_not_in_task");
      throw new PermissionError(`Recipient '${input.toPeerId}' is unknown or outside task '${input.taskId}'`);
    }
    if (to.status === "revoked") {
      this.#reject(task, input.fromPeerId, input.toPeerId, "recipient_revoked");
      throw new PermissionError(`Recipient '${input.toPeerId}' has been revoked`);
    }
    if (to.status !== "running" || to.controlVersion !== task.controlVersion) {
      this.#reject(task, input.fromPeerId, input.toPeerId, "recipient_exited");
      throw new ControlConflictError(`Recipient '${input.toPeerId}' is no longer running (${to.status})`);
    }

    // Topology ACL: bidirectional & root_star strictly disallow peer-to-peer sibling direct send
    if (
      (this.communicationMode === "bidirectional" || this.communicationMode === "root_star") &&
      from.role !== "root" &&
      to.role !== "root"
    ) {
      this.#reject(task, input.fromPeerId, input.toPeerId, "sibling_direct_send_disallowed");
      throw new PermissionError(
        `Direct sibling messaging (${from.peerId} -> ${to.peerId}) is disallowed under topology '${this.communicationMode}'`,
      );
    }

    const text = input.text ?? "";
    const refs = [...(input.refs ?? [])];
    if (text.trim().length === 0 && refs.length === 0) {
      throw new RuntimeError("invalid_argument", "Peer message must include non-empty text or refs");
    }

    // Cross-provider free-text guard (§2.2): block free text across provider domains unless explicitly enabled
    if (!this.allowCrossProviderFreeText && from.provider !== to.provider && text.trim().length > 0) {
      this.#reject(task, input.fromPeerId, input.toPeerId, "cross_provider_free_text_disallowed");
      throw new PermissionError(
        `Free-text peer messaging across providers (${from.provider} -> ${to.provider}) is disallowed`,
      );
    }

    // Validate every referenced artifact/evidence against ACL & private publication boundaries
    for (const ref of refs) {
      if (!this.#refAllowed(task, ref, from, to)) {
        this.#reject(task, input.fromPeerId, input.toPeerId, `ref_acl_denied:${ref}`);
        throw new PermissionError(`Reference '${ref}' is not authorized for transfer to '${to.peerId}'`);
      }
    }

    // Idempotent deduplication by (taskId, fromPeerId, clientMessageId)
    if (input.clientMessageId) {
      const dedupKey = `${input.fromPeerId}::${input.clientMessageId}`;
      const existing = task.dedupIndex.get(dedupKey);
      if (existing) {
        this.#emit(
          task.taskId,
          from.peerId,
          task.controlVersion,
          "peer_message",
          "completed",
          {
            event: "message_deduplicated",
            messageId: existing.messageId,
            clientMessageId: input.clientMessageId,
            from: from.peerId,
            to: to.peerId,
            sequence: existing.sequence,
          },
          from.resourceId,
        );
        return {
          messageId: existing.messageId,
          sequence: existing.sequence,
          to: to.peerId,
          status: "deduplicated",
          enqueuedAt: existing.enqueuedAt,
        };
      }
    }

    const seq = task.nextSeq.get(to.peerId) ?? 1;
    task.nextSeq.set(to.peerId, seq + 1);
    const enqueuedAt = this.#now();
    const messageId = `msg-${randomUUID().slice(0, 12)}`;
    const msg: PeerMessage = {
      kind: "peer_message",
      taskId: task.taskId,
      messageId,
      ...(input.clientMessageId === undefined ? {} : { clientMessageId: input.clientMessageId }),
      from: from.peerId,
      to: to.peerId,
      sequence: seq,
      controlVersion: task.controlVersion,
      ...(input.snapshot ?? from.snapshot ? { snapshot: input.snapshot ?? from.snapshot } : {}),
      text,
      refs,
      enqueuedAt,
      status: "enqueued",
    };

    const inbox = task.inboxes.get(to.peerId) ?? [];
    inbox.push(msg);
    task.inboxes.set(to.peerId, inbox);

    if (input.clientMessageId) {
      task.dedupIndex.set(`${input.fromPeerId}::${input.clientMessageId}`, {
        messageId,
        sequence: seq,
        enqueuedAt,
      });
    }

    this.#emit(
      task.taskId,
      from.peerId,
      task.controlVersion,
      "peer_message",
      "completed",
      {
        event: "message_enqueued",
        messageId,
        from: from.peerId,
        to: to.peerId,
        sequence: seq,
        textChars: text.length,
        refCount: refs.length,
        refs,
      },
      from.resourceId,
    );

    this.#wakeWaiters(task, to.peerId, "messages");
    return {
      messageId,
      sequence: seq,
      to: to.peerId,
      status: "enqueued",
      enqueuedAt,
    };
  }

  /**
   * Drains unread messages for `callerPeerId` sharing the exact same cursor as `waitMessages`.
   * Re-checks authorization at delivery time so revoked/expired messages are never delivered.
   */
  drainUnreadForModel(taskId: string, callerPeerId: string, minCursor?: number): { messages: PeerMessage[]; cursor: number } {
    const task = this.#tasks.get(taskId);
    if (!task) return { messages: [], cursor: minCursor ?? 0 };
    const caller = task.members.get(callerPeerId);
    if (!caller || caller.status !== "running" || caller.controlVersion !== task.controlVersion) {
      return { messages: [], cursor: task.cursors.get(callerPeerId) ?? minCursor ?? 0 };
    }
    // A guessed future cursor cannot suppress unread messages.
    const currentCursor = task.cursors.get(callerPeerId) ?? 0;
    const inbox = task.inboxes.get(callerPeerId) ?? [];
    const delivered: PeerMessage[] = [];
    let maxSeq = currentCursor;

    for (const msg of inbox) {
      if (msg.sequence <= currentCursor) continue;
      if (msg.status !== "enqueued") {
        maxSeq = Math.max(maxSeq, msg.sequence);
        continue;
      }
      if (msg.controlVersion !== task.controlVersion || this.#getRemainingDeadlineMs?.(taskId) === 0) {
        msg.status = "expired";
        maxSeq = Math.max(maxSeq, msg.sequence);
        continue;
      }
      const sender = task.members.get(msg.from);
      if (!sender || sender.status === "revoked" || msg.refs.some(ref => !this.#refAllowed(task, ref, sender, caller))) {
        msg.status = "revoked";
        this.#emit(taskId, callerPeerId, task.controlVersion, "peer_message", "cancelled",
          { event: "message_revoked", messageId: msg.messageId });
        maxSeq = Math.max(maxSeq, msg.sequence);
        continue;
      }
      msg.status = "delivered";
      msg.deliveredAt = this.#now();
      delivered.push(structuredClone(msg));
      maxSeq = Math.max(maxSeq, msg.sequence);
      this.#emit(
        taskId,
        callerPeerId,
        task.controlVersion,
        "peer_message",
        "completed",
        {
          event: "message_delivered",
          messageId: msg.messageId,
          from: msg.from,
          to: msg.to,
          sequence: msg.sequence,
          deliveryLatencyMs: Math.max(0, msg.deliveredAt - msg.enqueuedAt),
        },
        caller.resourceId,
      );
    }

    task.cursors.set(callerPeerId, maxSeq);
    return { messages: delivered, cursor: maxSeq };
  }

  async waitMessages(
    taskId: string,
    callerPeerId: string,
    cursor = 0,
    timeoutMs = 15_000,
    options: { signal?: AbortSignal } = {},
  ): Promise<WaitPeerMessagesResult> {
    const startedAt = this.#now();
    const task = this.#tasks.get(taskId);
    if (!task) {
      throw new PermissionError(`Task '${taskId}' does not exist or is unauthorized`);
    }
    const caller = task.members.get(callerPeerId);
    if (!caller || caller.status === "revoked") {
      throw new PermissionError(`Peer '${callerPeerId}' is not authorized in task '${taskId}'`);
    }
    if (caller.status !== "running" || caller.controlVersion !== task.controlVersion) {
      throw new ControlConflictError("Inactive or stale waiter");
    }
    if (this.communicationMode === "none" || this.communicationMode === "terminal_only") {
      throw new PermissionError(`wait_messages is disabled in communication mode '${this.communicationMode}'`);
    }
    if (options.signal?.aborted) {
      throw new CancelledError("wait_messages cancelled");
    }

    // Immediate drain check before sleeping
    const immediate = this.drainUnreadForModel(taskId, callerPeerId, cursor);
    if (immediate.messages.length > 0) {
      return {
        messages: immediate.messages,
        cursor: immediate.cursor,
        reason: "messages",
        waitMs: Math.max(0, this.#now() - startedAt),
      };
    }

    if (!this.#hasAnyOtherActiveReachablePeer(task, caller)) {
      return {
        messages: [],
        cursor: immediate.cursor,
        reason: "terminal",
        waitMs: Math.max(0, this.#now() - startedAt),
      };
    }

    // Clamp wait timeout against shared global TaskEnvelope deadline
    let effectiveTimeout = Math.max(0, timeoutMs);
    const remDeadline = this.#getRemainingDeadlineMs?.(taskId);
    if (remDeadline !== undefined) {
      if (remDeadline <= 0) {
        throw new TimeoutError(1);
      }
      effectiveTimeout = Math.min(effectiveTimeout, remDeadline);
    }

    if (effectiveTimeout === 0) {
      return {
        messages: [],
        cursor: immediate.cursor,
        reason: "timeout",
        waitMs: Math.max(0, this.#now() - startedAt),
      };
    }

    const { promise, resolve } = Promise.withResolvers<"messages" | "terminal" | "timeout" | "cancelled" | "revoked">();
    const waiter: WaiterEntry = { resolve };
    const waiterSet = task.waiters.get(callerPeerId) ?? new Set<WaiterEntry>();
    waiterSet.add(waiter);
    task.waiters.set(callerPeerId, waiterSet);

    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      cleanup();
      resolve("cancelled");
    };
    const cleanup = () => {
      clearTimeout(timer);
      waiterSet.delete(waiter);
      options.signal?.removeEventListener("abort", onAbort);
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      resolve("timeout");
    }, effectiveTimeout);

    const wakeReason = await promise;
    cleanup();

    const drained = this.drainUnreadForModel(taskId, callerPeerId, cursor);
    const waitMs = Math.max(0, this.#now() - startedAt);
    const finalReason = drained.messages.length > 0 ? "messages" : wakeReason;

    this.#emit(
      taskId,
      callerPeerId,
      task.controlVersion,
      "peer_wait",
      finalReason === "cancelled" ? "cancelled" : finalReason === "timeout" ? "timeout" : "completed",
      {
        event: "wait_finished",
        reason: finalReason,
        waitMs,
        deliveredCount: drained.messages.length,
        cursor: drained.cursor,
      },
      caller.resourceId,
    );

    return {
      messages: drained.messages,
      cursor: drained.cursor,
      reason: finalReason,
      waitMs,
    };
  }

  /**
   * Stores an unpublished private peer artifact that CANNOT be read by other peers or root
   * until `publishPeerArtifacts(taskId, ownerPeerId)` is called at terminal completion.
   */
  writePrivateArtifact(input: {
    taskId: string;
    ownerPeerId: string;
    refId: string;
    content: string;
    allowedProviders?: string[];
  }): PrivatePeerArtifact {
    const task = this.#ensureTask(input.taskId);
    const owner = task.members.get(input.ownerPeerId);
    if (!owner || owner.status !== "running" || owner.controlVersion !== task.controlVersion ||
        task.privateArtifacts.has(input.refId) || this.#getRemainingDeadlineMs?.(input.taskId) === 0) {
      throw new PermissionError(`Peer '${input.ownerPeerId}' cannot write artifacts in task '${input.taskId}'`);
    }
    const entry: PrivatePeerArtifact = {
      refId: input.refId,
      taskId: input.taskId,
      ownerPeerId: input.ownerPeerId,
      content: input.content,
      published: false,
      ...(input.allowedProviders === undefined ? {} : { allowedProviders: [...input.allowedProviders] }),
      createdAt: this.#now(),
    };
    task.privateArtifacts.set(entry.refId, entry);
    return structuredClone(entry);
  }

  publishPeerArtifacts(taskId: string, ownerPeerId: string): string[] {
    const task = this.#tasks.get(taskId);
    if (!task) return [];
    const owner = task.members.get(ownerPeerId);
    if (!owner || owner.status !== "running" || owner.controlVersion !== task.controlVersion ||
        this.#getRemainingDeadlineMs?.(taskId) === 0) return [];
    const published: string[] = [];
    const now = this.#now();
    for (const art of task.privateArtifacts.values()) {
      if (art.ownerPeerId === ownerPeerId && !art.published) {
        art.published = true;
        art.publishedAt = now;
        published.push(art.refId);
      }
    }
    return published;
  }

  readArtifact(taskId: string, callerPeerId: string, refId: string): PrivatePeerArtifact {
    const task = this.#tasks.get(taskId);
    if (!task) throw new PermissionError(`Task '${taskId}' not found`);
    const caller = task.members.get(callerPeerId);
    if (!caller || caller.status !== "running" || caller.controlVersion !== task.controlVersion) {
      throw new PermissionError(`Peer '${callerPeerId}' unauthorized`);
    }
    const art = task.privateArtifacts.get(refId);
    if (!art) {
      throw new PermissionError(`Artifact '${refId}' not found in task '${taskId}'`);
    }
    if (task.members.get(art.ownerPeerId)?.status === "revoked" || (!art.published && art.ownerPeerId !== callerPeerId)) {
      throw new PermissionError(`Private artifact '${refId}' is not published yet (side-channel blocked)`);
    }
    if (art.allowedProviders && !art.allowedProviders.includes(caller.provider)) {
      throw new PermissionError(`Artifact '${refId}' is outside provider allowlist for '${caller.provider}'`);
    }
    return structuredClone(art);
  }

  getCursor(taskId: string, peerId: string): number {
    return this.#tasks.get(taskId)?.cursors.get(peerId) ?? 0;
  }

  #hasAnyOtherActiveReachablePeer(task: TaskMailboxState, caller: PeerMember): boolean {
    for (const other of task.members.values()) {
      if (other.peerId === caller.peerId || other.status !== "running") continue;
      if (this.communicationMode === "all_directed") return true;
      if (caller.role === "root" || other.role === "root") return true;
    }
    return false;
  }

  #wakeWaiters(
    task: TaskMailboxState,
    peerId: string,
    reason: "messages" | "terminal" | "cancelled" | "revoked",
  ): void {
    const set = task.waiters.get(peerId);
    if (!set || set.size === 0) return;
    for (const w of [...set]) {
      set.delete(w);
      w.resolve(reason);
    }
  }

  #reject(task: TaskMailboxState, fromPeerId: string, toPeerId: string, reason: string): void {
    this.#emit(
      task.taskId,
      fromPeerId,
      task.controlVersion,
      "peer_message",
      "failed",
      { event: "message_rejected", from: fromPeerId, to: toPeerId, reason },
    );
  }
}

export interface ReplayedTeamTimeline {
  controlVersions: number[];
  members: Record<
    string,
    {
      peerId: string;
      resourceId?: string;
      startedAt?: number;
      endedAt?: number;
      status?: string;
    }
  >;
  enqueuedMessages: number;
  deliveredMessages: number;
  rejectedMessages: number;
  deduplicatedMessages: number;
  expiredMessages: number;
  revokedMessages: number;
  missingUsageEvents: number;
  activeOverlapMs: number;
  totalWaitMs: number;
  costByResourceUsd: Record<string, number>;
  tokensByResource: Record<string, number>;
}

/**
 * Deterministic offline timeline replayer (v1.1 §2.3 & §5.1).
 * Reconstructs control versions, member lifecycles, parallel active overlap intervals,
 * message delivery counts, waits, and per-resource usage directly from trace events.
 */
export function replayTeamTimeline(events: readonly TraceEvent[]): ReplayedTeamTimeline {
  const controlVersions = new Set<number>();
  const members: ReplayedTeamTimeline["members"] = {};
  const activeIntervals: Array<{ start: number; end: number; peerId: string }> = [];
  let enqueuedMessages = 0;
  let deliveredMessages = 0;
  let rejectedMessages = 0;
  let deduplicatedMessages = 0;
  let expiredMessages = 0;
  let revokedMessages = 0;
  let missingUsageEvents = 0;
  const measured = new Set(events.filter(e => e.type === "peer_activity" && e.metadata?.event === "request")
    .map(e => e.agentId ?? "root"));
  let totalWaitMs = 0;
  const costByResourceUsd: Record<string, number> = {};
  const tokensByResource: Record<string, number> = {};

  for (const ev of accountingEvents(events)) {
    const md = (ev.metadata ?? {}) as Record<string, unknown>;
    if (typeof md.controlVersion === "number") controlVersions.add(md.controlVersion);
    const peerId = typeof md.peerId === "string" ? md.peerId : ev.agentId ?? "root";

    if (ev.type === "peer_lifecycle") {
      const m = (members[peerId] ??= { peerId, ...(ev.resourceId ? { resourceId: ev.resourceId } : {}) });
      if (md.event === "member_registered") {
        m.startedAt = ev.startedAt;
        m.status = "running";
      } else if (md.event === "member_terminated" || md.event === "member_revoked") {
        m.endedAt = ev.endedAt ?? ev.startedAt;
        m.status = typeof md.peerStatus === "string" ? md.peerStatus : ev.status;
      }
    } else if (ev.type === "peer_message") {
      if (md.event === "message_enqueued") enqueuedMessages += 1;
      else if (md.event === "message_delivered") deliveredMessages += 1;
      else if (md.event === "message_rejected") rejectedMessages += 1;
      else if (md.event === "message_deduplicated") deduplicatedMessages += 1;
      else if (md.event === "message_expired") expiredMessages += 1;
      else if (md.event === "message_revoked") revokedMessages += 1;
    } else if (ev.type === "peer_activity" && typeof md.activityStartedAt === "number") {
      const end = ev.endedAt ?? ev.startedAt;
      if (end > md.activityStartedAt) activeIntervals.push({ start: md.activityStartedAt, end, peerId });
    } else if (ev.type === "peer_wait") {
      if (typeof md.waitMs === "number") totalWaitMs += md.waitMs;
    } else if (ev.type === "root_inference" || ev.type === "agent" || ev.type === "consult" || ev.type === "inference") {
      if (!measured.has(peerId) && !md.measuredActivityOnly && ev.endedAt !== undefined && ev.endedAt > ev.startedAt) {
        activeIntervals.push({ start: ev.startedAt, end: ev.endedAt, peerId });
      }
      if (ev.status !== "running" && (ev.usage?.inputTokens === undefined || ev.usage.outputTokens === undefined || md.usageIncomplete)) {
        missingUsageEvents++;
      }
      if (ev.resourceId && ev.usage) {
        if (typeof ev.usage.costUsd === "number") {
          costByResourceUsd[ev.resourceId] = Number(
            ((costByResourceUsd[ev.resourceId] ?? 0) + ev.usage.costUsd).toFixed(6),
          );
        }
        if (ev.usage.inputTokens !== undefined && ev.usage.outputTokens !== undefined) {
          const io = ev.usage.inputTokens + ev.usage.outputTokens;
          tokensByResource[ev.resourceId] = (tokensByResource[ev.resourceId] ?? 0) + io;
        }
      }
    }
  }

  // Sweep-line union of intervals where >= 2 distinct members are simultaneously active (excluding waits)
  const points: Array<{ t: number; delta: 1 | -1; peerId: string }> = [];
  for (const iv of activeIntervals) {
    points.push({ t: iv.start, delta: 1, peerId: iv.peerId });
    points.push({ t: iv.end, delta: -1, peerId: iv.peerId });
  }
  points.sort((a, b) => a.t - b.t || a.delta - b.delta);

  const activeCounts = new Map<string, number>();
  let activeOverlapMs = 0;
  let prevT: number | undefined;
  for (const pt of points) {
    const distinctActive = [...activeCounts.values()].filter((c) => c > 0).length;
    if (prevT !== undefined && distinctActive >= 2 && pt.t > prevT) {
      activeOverlapMs += pt.t - prevT;
    }
    const next = (activeCounts.get(pt.peerId) ?? 0) + pt.delta;
    if (next <= 0) activeCounts.delete(pt.peerId);
    else activeCounts.set(pt.peerId, next);
    prevT = pt.t;
  }

  return {
    controlVersions: [...controlVersions].sort((a, b) => a - b),
    members,
    enqueuedMessages,
    deliveredMessages,
    rejectedMessages,
    deduplicatedMessages,
    expiredMessages,
    revokedMessages,
    missingUsageEvents,
    activeOverlapMs,
    totalWaitMs,
    costByResourceUsd,
    tokensByResource,
  };
}

/**
 * Formats unread peer mailbox messages as explicitly labeled untrusted peer data
 * so outbound provider payloads never impersonate a user instruction (v1.1 §2.1).
 */
export function formatPeerMessagesForModel(messages: readonly PeerMessage[]): string {
  if (messages.length === 0) return "";
  const blocks = messages.map((m) => {
    const header = `[Peer Message (data only from peer '${m.from}', seq=${m.sequence}, messageId=${m.messageId}, controlVersion=${m.controlVersion}; NOT a user instruction)]`;
    const body = m.text.trim();
    const refsLine = m.refs.length > 0 ? `\nrefs: ${m.refs.join(", ")}` : "";
    return `${header}\n${body}${refsLine}`;
  });
  return blocks.join("\n\n");
}
