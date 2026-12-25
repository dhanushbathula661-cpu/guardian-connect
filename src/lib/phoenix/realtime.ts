import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { createSosMessage, getSosMessage, listSosMessages } from "./api";
import type { SosMessageRow } from "./api";
import { EMERGENCY_TYPES, SOS_STATUSES } from "./constants";
import type { SosStatus } from "./constants";

/*
 * Live SOS over Supabase Realtime Broadcast, on private channels. Row-level
 * security on realtime.messages decides who may join (see
 * supabase/migrations/*_realtime_sos_broadcast.sql):
 *
 *   sos:<alertId>  "location" from the owner's phone; "status" from the database.
 *                  Only the owner and admins can listen. Only the owner can send.
 *   admin:sos      "raised" / "status" from the database. Only admins can listen;
 *                  nobody can send from a browser, so these can't be spoofed.
 *
 * Broadcasts aren't stored. The database stays the record of truth; these events
 * only make screens update the moment something happens. Every payload is
 * validated on arrival, since another client produced it.
 */

export const ADMIN_SOS_TOPIC = "admin:sos";
export const sosTopic = (alertId: string) => `sos:${alertId}`;

/** How often a phone sends its position while an SOS is live. */
export const LOCATION_INTERVAL_MS = 5000;
const TRAIL_LIMIT = 60;
/** Wait this long after the last user leaves before closing a channel. */
const LINGER_MS = 3000;
const JOIN_TIMEOUT_MS = 15000;
/** After this many failed joins in a row, show "failed" (retries continue). */
const SHOW_FAILED_AFTER = 3;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30000;

/**
 * Wait before rejoin attempt `attempt` (1-based): 1s, 2s, 4s … capped at 30s,
 * with ±20% jitter so many tabs don't retry in lockstep.
 */
export function retryDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.8 + random() * 0.4));
}

export interface LivePosition {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  /** When the phone sent it (phone clock). */
  at: string;
}

export interface SosStatusEvent {
  status: SosStatus;
  at: string;
}

export interface AdminSosEvent {
  id: string;
  status: SosStatus;
  emergency_type: string;
  at: string;
}

export type Connection = "connecting" | "live" | "reconnecting" | "failed";

/* -------------------------------- validation -------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Payload = Record<string, unknown>;

const isStatus = (value: unknown): value is SosStatus =>
  typeof value === "string" && (SOS_STATUSES as string[]).includes(value);

const isTime = (value: unknown): value is string =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));

const isCoordinate = (value: unknown, limit: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limit;

export function parseLocation(p: Payload): LivePosition | null {
  const { latitude, longitude, accuracy, at } = p;
  if (!isCoordinate(latitude, 90) || !isCoordinate(longitude, 180) || !isTime(at)) return null;
  return {
    latitude,
    longitude,
    accuracy:
      typeof accuracy === "number" && Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null,
    at,
  };
}

export function parseStatus(p: Payload): SosStatusEvent | null {
  const { status, at } = p;
  return isStatus(status) && isTime(at) ? { status, at } : null;
}

export function parseAdminSos(p: Payload): AdminSosEvent | null {
  const { id, status, emergency_type, at } = p;
  if (typeof id !== "string" || !UUID.test(id) || !isStatus(status) || !isTime(at)) return null;
  const known =
    typeof emergency_type === "string" &&
    (EMERGENCY_TYPES as readonly string[]).includes(emergency_type);
  return { id, status, emergency_type: known ? emergency_type : "GENERAL", at };
}

/* ------------------------------ announcements ------------------------------- */

export const ANNOUNCEMENTS_TOPIC = "announcements";
export const ANNOUNCEMENT_SEVERITIES = ["info", "warning", "critical"] as const;
export type AnnouncementSeverity = (typeof ANNOUNCEMENT_SEVERITIES)[number];

export interface Announcement {
  id: string;
  title: string;
  body: string;
  severity: AnnouncementSeverity;
  created_by: string;
  created_at: string;
}

export function parseAnnouncement(p: Payload): Announcement | null {
  const { id, title, body, severity, created_by, created_at } = p;
  if (
    typeof id !== "string" ||
    !UUID.test(id) ||
    typeof created_by !== "string" ||
    !UUID.test(created_by) ||
    typeof title !== "string" ||
    title.trim().length === 0 ||
    title.length > 120 ||
    typeof body !== "string" ||
    body.trim().length === 0 ||
    body.length > 500 ||
    typeof severity !== "string" ||
    !(ANNOUNCEMENT_SEVERITIES as readonly string[]).includes(severity) ||
    !isTime(created_at)
  ) {
    return null;
  }
  return { id, title, body, severity: severity as AnnouncementSeverity, created_by, created_at };
}

/* --------------------------------- SOS chat --------------------------------- */

/*
 * Two-way chat between the person who raised an SOS and the responders (admins).
 * It runs on its own private topic, `sos-chat:<alertId>`, not on `sos:<alertId>`:
 * Realtime checks send permission once per channel and caches it, so one topic
 * can't let admins send chat while keeping location owner-only. Owner and admins
 * may both listen and send here (see *_sos_chat.sql).
 *
 * Messages are stored in public.sos_messages (see *_sos_messages.sql), and a
 * trigger broadcasts each one here as "message". "typing" and "read" are sent
 * by clients on the same topic and are not stored.
 */
export const sosChatTopic = (alertId: string) => `sos-chat:${alertId}`;
export const CHAT_MAX_LENGTH = 500;
const CHAT_LIMIT = 200;

export type ChatRole = "user" | "admin";

export interface ChatMessage {
  id: string;
  sender_id: string;
  sender_role: ChatRole;
  text: string;
  at: string;
}

export function parseMessage(p: Payload): ChatMessage | null {
  const { id, sender_id, sender_role, text, at } = p;
  if (
    typeof id !== "string" ||
    !UUID.test(id) ||
    typeof sender_id !== "string" ||
    !UUID.test(sender_id) ||
    (sender_role !== "user" && sender_role !== "admin") ||
    typeof text !== "string" ||
    !isTime(at)
  ) {
    return null;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > CHAT_MAX_LENGTH) return null;
  return { id, sender_id, sender_role, text: trimmed, at };
}

/** "typing": someone is composing. Sent at most once per TYPING_THROTTLE_MS. */
export interface TypingEvent {
  sender_id: string;
  at: string;
}

/** "read": the sender has seen everything up to and including last_message_id. */
export interface ReadEvent {
  sender_id: string;
  last_message_id: string;
  at: string;
}

export const TYPING_THROTTLE_MS = 2000;
/** Hide "is typing…" this long after the last typing event. */
export const TYPING_VISIBLE_MS = 4000;

export function parseTyping(p: Payload): TypingEvent | null {
  const { sender_id, at } = p;
  return typeof sender_id === "string" && UUID.test(sender_id) && isTime(at)
    ? { sender_id, at }
    : null;
}

export function parseRead(p: Payload): ReadEvent | null {
  const { sender_id, last_message_id, at } = p;
  if (typeof sender_id !== "string" || !UUID.test(sender_id)) return null;
  if (typeof last_message_id !== "string" || !UUID.test(last_message_id)) return null;
  return isTime(at) ? { sender_id, last_message_id, at } : null;
}

/** Returns true at most once per `intervalMs`; `now` is injectable for tests. */
export function createThrottle(intervalMs: number, now: () => number = Date.now) {
  let last = -Infinity;
  return () => {
    const t = now();
    if (t - last < intervalMs) return false;
    last = t;
    return true;
  };
}

/* ---------------------------- responder location ---------------------------- */

/*
 * A responder's own position while they head to an SOS, on its own private
 * topic `sos-responder:<alertId>`: only admins may send there, and the owner and
 * admins may listen (see *_responder_location.sql). It is separate from
 * sos:<alertId> for the same reason as chat: send permission is cached per
 * channel, so sharing a topic would let admins send fake "location" events.
 */
export const sosResponderTopic = (alertId: string) => `sos-responder:${alertId}`;

export interface ResponderPosition extends LivePosition {
  responder_id: string;
}

export function parseResponderLocation(p: Payload): ResponderPosition | null {
  const { responder_id } = p;
  if (typeof responder_id !== "string" || !UUID.test(responder_id)) return null;
  const position = parseLocation(p);
  return position ? { ...position, responder_id } : null;
}

/* ------------------------------ channel manager ----------------------------- */

type Handler = (payload: Payload) => void;

interface SharedChannel {
  topic: string;
  channel: RealtimeChannel | null;
  handlers: Map<string, Set<Handler>>;
  users: number;
  connection: Connection;
  watchers: Set<(connection: Connection) => void>;
  /** Resolves true once joined, false if the first join fails. */
  ready: Promise<boolean>;
  lingerTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  /** Everyone tracked on this topic (only for presence topics). */
  presence: PresenceMember[];
  presenceWatchers: Set<(members: PresenceMember[]) => void>;
  /** What this tab tracks here, by caller; re-sent after every (re)join. */
  tracked: Map<symbol, PresenceMember>;
  /** Failed joins in a row; reset on success. */
  attempts: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

/* --------------------------------- presence --------------------------------- */

/*
 * Presence runs on channels we already have, never new ones:
 *   admin:sos       admins track themselves while the app is open → "On duty".
 *   sos:<alertId>   admins track themselves while following that SOS, so the
 *                   person can see "2 responders are watching your SOS".
 * The presence policies (*_presence.sql) let only admins track, and only the
 * owner and admins see who's there. They are separate from the broadcast
 * policies, so tracking on sos:<id> does not let an admin send "location".
 */
export interface PresenceMember {
  user_id: string;
  role: ChatRole;
  name: string | null;
}

const PRESENCE_TOPIC = /^(admin:sos|sos:[0-9a-f-]{36})$/i;
const wantsPresence = (topic: string) => PRESENCE_TOPIC.test(topic);

export function parsePresenceMember(p: unknown): PresenceMember | null {
  if (typeof p !== "object" || p === null) return null;
  const { user_id, role, name } = p as Payload;
  if (typeof user_id !== "string" || !UUID.test(user_id)) return null;
  if (role !== "user" && role !== "admin") return null;
  const label = typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : null;
  return { user_id, role, name: label };
}

/** One entry per person, however many tabs or devices they have open. */
export function uniqueMembers(state: Record<string, unknown[]>): PresenceMember[] {
  const byUser = new Map<string, PresenceMember>();
  for (const metas of Object.values(state)) {
    for (const meta of metas) {
      const member = parsePresenceMember(meta);
      if (member && !byUser.has(member.user_id)) byUser.set(member.user_id, member);
    }
  }
  return [...byUser.values()];
}

/*
 * One channel per topic, shared by everyone in this tab. supabase.channel()
 * hands back an existing channel for the same topic, including one that is
 * still leaving, so a topic is only reopened after its previous channel has
 * fully closed (`leaving`).
 */
const channels = new Map<string, SharedChannel>();
const leaving = new Map<string, Promise<unknown>>();

function setConnection(shared: SharedChannel, connection: Connection) {
  if (shared.connection === connection) return;
  shared.connection = connection;
  shared.watchers.forEach((watch) => watch(connection));
}

/** Close everything for good: nobody uses this topic any more. */
function teardown(shared: SharedChannel) {
  shared.closed = true;
  if (shared.retryTimer) {
    clearTimeout(shared.retryTimer);
    shared.retryTimer = null;
  }
  dropChannel(shared);
}

/** Remove the underlying socket channel, keeping the shared entry and its users. */
function dropChannel(shared: SharedChannel) {
  const { channel, topic } = shared;
  shared.channel = null;
  if (!channel) return;
  const done = supabase.removeChannel(channel).catch(() => undefined);
  leaving.set(topic, done);
  void done.then(() => {
    if (leaving.get(topic) === done) leaving.delete(topic);
  });
}

async function open(shared: SharedChannel): Promise<boolean> {
  await leaving.get(shared.topic);
  // Everyone may have left while we waited (fast navigation, StrictMode).
  if (shared.closed) return false;

  const presence = wantsPresence(shared.topic);
  const channel = supabase.channel(shared.topic, {
    config: {
      private: true,
      broadcast: { self: false, ack: false },
      ...(presence ? { presence: { enabled: true } } : {}),
    },
  });
  shared.channel = channel;

  if (presence) {
    channel.on("presence", { event: "sync" }, () => {
      shared.presence = uniqueMembers(channel.presenceState() as Record<string, unknown[]>);
      shared.presenceWatchers.forEach((watch) => watch(shared.presence));
    });
  }

  channel.on("broadcast", { event: "*" }, (message) => {
    const set = shared.handlers.get(message["event"] as string);
    const payload: unknown = message["payload"];
    if (!set || typeof payload !== "object" || payload === null) return;
    set.forEach((handler) => handler(payload as Payload));
  });

  return new Promise<boolean>((resolve) => {
    let joined = false;
    let settled = false;

    const fail = (reason: string, err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      console.warn(`[realtime] ${shared.topic}: ${reason}`, err?.message ?? "");
      // Throw away this attempt's channel but keep the topic's users, handlers
      // and watchers, and try again.
      if (shared.channel === channel) dropChannel(shared);
      resolve(false);
      scheduleRetry(shared);
    };

    const timer = setTimeout(() => fail("TIMED_OUT"), JOIN_TIMEOUT_MS);

    // supabase-js hands the signed-in user's JWT to the socket itself (and keeps
    // it fresh), which is what private channels authorise against.
    channel.subscribe((status, err) => {
      // Ignore a discarded attempt's late callbacks.
      if (shared.closed || shared.channel !== channel) return;
      if (status === "SUBSCRIBED") {
        joined = true;
        shared.attempts = 0;
        setConnection(shared, "live");
        // A rejoin starts with no presence for us; put back what this tab tracks.
        const latest = [...shared.tracked.values()].pop();
        if (latest) void channel.track({ ...latest }).catch(() => undefined);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        // Before the first join this means "not allowed" or "unreachable".
        // After it, the socket dropped and realtime-js rejoins on its own.
        if (!joined) fail(status, err);
        else setConnection(shared, "reconnecting");
      }
    });
  });
}

/** Join (or rejoin) a topic; a failure schedules the next attempt. */
function start(shared: SharedChannel): Promise<boolean> {
  shared.ready = open(shared).catch((err: unknown) => {
    console.warn(`[realtime] ${shared.topic}: join failed`, err);
    if (shared.channel) dropChannel(shared);
    scheduleRetry(shared);
    return false;
  });
  return shared.ready;
}

/**
 * After a failed join, try again with backoff for as long as someone is using
 * the topic. Early failures show as "connecting"; after a few, "failed" (e.g.
 * no access, or offline), but it keeps trying so it recovers on its own.
 */
function scheduleRetry(shared: SharedChannel) {
  if (shared.closed || shared.retryTimer) return;
  if (shared.users <= 0) {
    if (channels.get(shared.topic) === shared) channels.delete(shared.topic);
    teardown(shared);
    return;
  }
  shared.attempts += 1;
  setConnection(shared, shared.attempts >= SHOW_FAILED_AFTER ? "failed" : "connecting");
  shared.retryTimer = setTimeout(() => {
    shared.retryTimer = null;
    // Everyone may have left meanwhile; release()'s linger will tear it down.
    if (!shared.closed && shared.users > 0) void start(shared);
  }, retryDelay(shared.attempts));
}

/** Skip the wait: retry every waiting topic now (back online, tab shown again). */
function retryNow() {
  channels.forEach((shared) => {
    if (!shared.retryTimer || shared.closed || shared.users <= 0) return;
    clearTimeout(shared.retryTimer);
    shared.retryTimer = null;
    void start(shared);
  });
}

if (typeof window !== "undefined") {
  window.addEventListener("online", retryNow);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") retryNow();
  });
}

function acquire(topic: string): SharedChannel {
  const existing = channels.get(topic);
  if (existing) {
    existing.users += 1;
    if (existing.lingerTimer) {
      clearTimeout(existing.lingerTimer);
      existing.lingerTimer = null;
    }
    return existing;
  }

  const shared: SharedChannel = {
    topic,
    channel: null,
    handlers: new Map(),
    users: 1,
    connection: "connecting",
    watchers: new Set(),
    ready: Promise.resolve(false),
    lingerTimer: null,
    closed: false,
    presence: [],
    presenceWatchers: new Set(),
    tracked: new Map(),
    attempts: 0,
    retryTimer: null,
  };
  channels.set(topic, shared);
  void start(shared);
  return shared;
}

function release(shared: SharedChannel) {
  shared.users -= 1;
  if (shared.users > 0 || shared.closed) return;
  // Linger briefly: moving between two pages about the same SOS shouldn't
  // close the channel and immediately reopen it.
  shared.lingerTimer = setTimeout(() => {
    shared.lingerTimer = null;
    if (shared.users > 0) return;
    if (channels.get(shared.topic) === shared) channels.delete(shared.topic);
    teardown(shared);
  }, LINGER_MS);
}

/**
 * Listen for one event on a topic. `onConnection` reports the channel's state
 * now and whenever it changes. Returns an unsubscribe function.
 */
export function listen(
  topic: string,
  event: string,
  handler: (payload: Payload) => void,
  onConnection?: (connection: Connection) => void,
) {
  const shared = acquire(topic);
  const set = shared.handlers.get(event) ?? new Set<Handler>();
  set.add(handler);
  shared.handlers.set(event, set);
  if (onConnection) {
    shared.watchers.add(onConnection);
    onConnection(shared.connection);
  }
  return () => {
    set.delete(handler);
    if (onConnection) shared.watchers.delete(onConnection);
    release(shared);
  };
}

/**
 * Send one event on a topic this tab is already listening to. Resolves false
 * if the channel isn't joined (or never joins) or the server didn't take it.
 */
async function sendOn(topic: string, event: string, payload: Payload): Promise<boolean> {
  const shared = channels.get(topic);
  if (!shared || !(await shared.ready) || !shared.channel || shared.connection !== "live") {
    return false;
  }
  const result = await shared.channel.send({ type: "broadcast", event, payload });
  return result === "ok";
}

/** Follow who is present on a presence topic. Reports the current list at once. */
export function watchPresence(topic: string, handler: (members: PresenceMember[]) => void) {
  const shared = acquire(topic);
  shared.presenceWatchers.add(handler);
  handler(shared.presence);
  return () => {
    shared.presenceWatchers.delete(handler);
    release(shared);
  };
}

/** Show this person as present on a topic until the returned function is called. */
export function trackPresence(topic: string, member: PresenceMember) {
  const shared = acquire(topic);
  const key = Symbol(topic);
  shared.tracked.set(key, member);
  void shared.ready.then((ok) => {
    if (ok && shared.tracked.has(key) && shared.channel && shared.connection === "live") {
      void shared.channel.track({ ...member }).catch(() => undefined);
    }
  });
  return () => {
    shared.tracked.delete(key);
    const next = [...shared.tracked.values()].pop();
    const channel = shared.channel;
    if (channel && shared.connection === "live") {
      void (next ? channel.track({ ...next }) : channel.untrack()).catch(() => undefined);
    }
    release(shared);
  };
}

/** Admin feed of SOS raised / status changes, already validated. */
export function listenAdminSos(handler: (kind: "raised" | "status", event: AdminSosEvent) => void) {
  const offs = (["raised", "status"] as const).map((kind) =>
    listen(ADMIN_SOS_TOPIC, kind, (payload) => {
      const event = parseAdminSos(payload);
      if (event) handler(kind, event);
    }),
  );
  return () => offs.forEach((off) => off());
}

/** Admin announcements for every signed-in user, already validated. */
export function listenAnnouncements(handler: (announcement: Announcement) => void) {
  return listen(ANNOUNCEMENTS_TOPIC, "announcement", (payload) => {
    const announcement = parseAnnouncement(payload);
    if (announcement) handler(announcement);
  });
}

/* ----------------------------------- hooks ---------------------------------- */

/**
 * Follow one SOS live. Pass `{ location: false }` for status changes only.
 * `receivedAt` uses this device's clock, so staleness doesn't depend on the
 * sender's clock being right.
 */
export function useLiveSos(alertId: string | null, options: { location?: boolean } = {}) {
  const wantLocation = options.location ?? true;
  const [position, setPosition] = useState<LivePosition | null>(null);
  const [receivedAt, setReceivedAt] = useState<number | null>(null);
  const [trail, setTrail] = useState<LivePosition[]>([]);
  const [status, setStatus] = useState<SosStatusEvent | null>(null);
  const [connection, setConnectionState] = useState<Connection>("connecting");

  useEffect(() => {
    // A different SOS starts from a clean slate.
    setPosition(null);
    setReceivedAt(null);
    setTrail([]);
    setStatus(null);
    setConnectionState("connecting");
    if (!alertId) return;

    const topic = sosTopic(alertId);
    const offStatus = listen(
      topic,
      "status",
      (payload) => {
        const next = parseStatus(payload);
        if (next) setStatus(next);
      },
      setConnectionState,
    );
    const offLocation = wantLocation
      ? listen(topic, "location", (payload) => {
          const next = parseLocation(payload);
          if (!next) return;
          setPosition(next);
          setReceivedAt(Date.now());
          setTrail((prev) => [...prev, next].slice(-TRAIL_LIMIT));
        })
      : () => undefined;

    return () => {
      offStatus();
      offLocation();
    };
  }, [alertId, wantLocation]);

  return { position, receivedAt, trail, status, connection };
}

/* ---------------------------------- SOS chat --------------------------------- */

export interface ChatState {
  messages: ChatMessage[];
  /** Set once history has loaded (or failed to). */
  loaded: boolean;
  connection: Connection;
  /** Ids of other people typing right now. */
  typing: string[];
  /** Newest message of mine the other side has read, if any. */
  readUpTo: string | null;
}

/** Place a message by time, ignoring one we already have. */
export function mergeMessage(list: ChatMessage[], message: ChatMessage): ChatMessage[] {
  if (list.some((m) => m.id === message.id)) return list;
  return [...list, message].sort((a, b) => a.at.localeCompare(b.at)).slice(-CHAT_LIMIT);
}

/**
 * The newest message of `userId`'s that someone else has read, given the id of
 * the last message they reported reading.
 */
export function readUpTo(
  messages: ChatMessage[],
  userId: string | null,
  lastReadId: string | null,
): string | null {
  if (!userId || !lastReadId) return null;
  const index = messages.findIndex((m) => m.id === lastReadId);
  if (index === -1) return null;
  for (let i = index; i >= 0; i -= 1) {
    if (messages[i]!.sender_id === userId) return messages[i]!.id;
  }
  return null;
}

/** Shown as the sender of a message whose account has since been deleted. */
export const DELETED_SENDER = "00000000-0000-0000-0000-000000000000";

/**
 * Whether a "read" receipt counts. Read receipts carry a sender id the client
 * chose, so only the other side of the conversation is believed: the owner
 * listens to responders, responders listen to the owner, and nobody's own
 * devices mark their own messages read.
 */
export function acceptRead(
  event: ReadEvent,
  { userId, ownerId }: { userId: string | null; ownerId: string | null },
): boolean {
  if (!userId || !ownerId || event.sender_id === userId) return false;
  return userId === ownerId ? event.sender_id !== ownerId : event.sender_id === ownerId;
}

/** Keep the later of two read positions, so a late receipt can't move the tick back. */
export function laterRead(
  messages: ChatMessage[],
  current: string | null,
  next: string,
): string | null {
  if (!current) return next;
  const a = messages.findIndex((m) => m.id === current);
  const b = messages.findIndex((m) => m.id === next);
  if (b === -1) return current;
  return a === -1 || b > a ? next : current;
}

/**
 * Live chat for one SOS.
 *
 * Messages are rows in public.sos_messages: history loads from the table, and
 * a database trigger broadcasts each new row on sos-chat:<alertId> for instant
 * delivery. A broadcast "message" is only a hint: the row is re-read before it
 * is shown, so a client can't make up a message or its sender.
 *
 * "typing" and "read" are client broadcasts on the same topic and aren't stored.
 * The role shown comes from whether the sender is the SOS owner.
 */
export function useSosChat(
  alertId: string | null,
  {
    userId,
    ownerId,
    active = true,
  }: { userId: string | null; ownerId: string | null; active?: boolean },
) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [connection, setConnectionState] = useState<Connection>("connecting");
  const [typingAt, setTypingAt] = useState<Record<string, number>>({});
  const [lastReadByOthers, setLastReadByOthers] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const typingThrottle = useRef(createThrottle(TYPING_THROTTLE_MS));
  const lastReadSent = useRef<string | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;
  const fetching = useRef(new Set<string>());
  const identity = useRef({ userId, ownerId });
  identity.current = { userId, ownerId };

  const toChat = (row: SosMessageRow): ChatMessage => ({
    id: row.id,
    sender_id: row.sender_id ?? DELETED_SENDER,
    sender_role: row.sender_id !== null && row.sender_id === ownerId ? "user" : "admin",
    text: row.text,
    at: row.created_at,
  });
  const toChatRef = useRef(toChat);
  toChatRef.current = toChat;

  useEffect(() => {
    setMessages([]);
    setLoaded(false);
    setConnectionState("connecting");
    setTypingAt({});
    setLastReadByOthers(null);
    lastReadSent.current = null;
    fetching.current.clear();
    if (!alertId) return;
    let cancelled = false;
    const topic = sosChatTopic(alertId);

    void listSosMessages(alertId).then(
      (rows) => {
        if (cancelled) return;
        setMessages((prev) => rows.map((row) => toChatRef.current(row)).reduce(mergeMessage, prev));
        setLoaded(true);
      },
      () => {
        if (!cancelled) setLoaded(true);
      },
    );

    const offMessage = listen(
      topic,
      "message",
      (payload) => {
        const hint = parseMessage(payload);
        // The hint is only a nudge: skip ones we have or are already fetching.
        if (!hint || fetching.current.has(hint.id)) return;
        if (messagesRef.current.some((m) => m.id === hint.id)) return;
        fetching.current.add(hint.id);
        void getSosMessage(hint.id).then((row) => {
          fetching.current.delete(hint.id);
          if (cancelled || !row || row.alert_id !== alertId) return;
          const message = toChatRef.current(row);
          setMessages((prev) => mergeMessage(prev, message));
          // A message ends that person's "typing…".
          setTypingAt((prev) => {
            if (!(message.sender_id in prev)) return prev;
            const next = { ...prev };
            delete next[message.sender_id];
            return next;
          });
        });
      },
      setConnectionState,
    );
    const offTyping = listen(topic, "typing", (payload) => {
      const event = parseTyping(payload);
      if (event) setTypingAt((prev) => ({ ...prev, [event.sender_id]: Date.now() }));
    });
    const offRead = listen(topic, "read", (payload) => {
      const event = parseRead(payload);
      if (!event || !acceptRead(event, identity.current)) return;
      setLastReadByOthers((prev) => laterRead(messagesRef.current, prev, event.last_message_id));
    });

    return () => {
      cancelled = true;
      offMessage();
      offTyping();
      offRead();
    };
  }, [alertId]);

  // Broadcast doesn't replay: after every (re)join, catch up from the table on
  // anything sent while we were joining or disconnected.
  useEffect(() => {
    if (!alertId || connection !== "live") return;
    let cancelled = false;
    void listSosMessages(alertId).then(
      (rows) => {
        if (!cancelled) {
          setMessages((prev) =>
            rows.map((row) => toChatRef.current(row)).reduce(mergeMessage, prev),
          );
        }
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [alertId, connection]);

  // Roles depend on the owner, which may arrive after the messages.
  useEffect(() => {
    setMessages((prev) =>
      prev.map((m) => ({
        ...m,
        sender_role: m.sender_id !== DELETED_SENDER && m.sender_id === ownerId ? "user" : "admin",
      })),
    );
  }, [ownerId]);

  // Tick while someone is typing so the indicator clears on time.
  const anyTyping = Object.keys(typingAt).length > 0;
  useEffect(() => {
    if (!anyTyping) return;
    const timer = window.setInterval(() => {
      const t = Date.now();
      setNow(t);
      // Forget people who stopped typing, so this timer stops too.
      setTypingAt((prev) => {
        const next = Object.fromEntries(
          Object.entries(prev).filter(([, at]) => t - at < TYPING_VISIBLE_MS),
        );
        return Object.keys(next).length === Object.keys(prev).length ? prev : next;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [anyTyping]);

  const typing = Object.entries(typingAt)
    .filter(([id, at]) => id !== userId && now - at < TYPING_VISIBLE_MS)
    .map(([id]) => id);

  // Tell the other side what we've seen: the newest message from someone else,
  // once, while this tab is visible.
  const newestFromOthers = [...messages].reverse().find((m) => m.sender_id !== userId)?.id;
  useEffect(() => {
    if (!alertId || !userId || !newestFromOthers || connection !== "live") return;
    if (lastReadSent.current === newestFromOthers) return;
    const sendRead = () => {
      if (document.visibilityState !== "visible" || lastReadSent.current === newestFromOthers)
        return;
      lastReadSent.current = newestFromOthers;
      void sendOn(sosChatTopic(alertId), "read", {
        sender_id: userId,
        last_message_id: newestFromOthers,
        at: new Date().toISOString(),
      });
    };
    sendRead();
    document.addEventListener("visibilitychange", sendRead);
    return () => document.removeEventListener("visibilitychange", sendRead);
  }, [alertId, userId, newestFromOthers, connection]);

  /** Call on every keystroke; sends at most one "typing" per TYPING_THROTTLE_MS. */
  const notifyTyping = () => {
    if (!alertId || !userId || !active || !typingThrottle.current()) return;
    void sendOn(sosChatTopic(alertId), "typing", {
      sender_id: userId,
      at: new Date().toISOString(),
    });
  };

  /** Saves the message; the database broadcasts it to everyone else. */
  const send = async (text: string): Promise<boolean> => {
    const trimmed = text.trim();
    if (!alertId || !userId || !trimmed || trimmed.length > CHAT_MAX_LENGTH) return false;
    try {
      const row = await createSosMessage(alertId, trimmed);
      setMessages((prev) => mergeMessage(prev, toChatRef.current(row)));
      return true;
    } catch {
      return false;
    }
  };

  return {
    messages,
    loaded,
    connection,
    typing,
    readUpTo: readUpTo(messages, userId, lastReadByOthers),
    send,
    notifyTyping,
  };
}

/* --------------------------------- presence hooks ---------------------------- */

/** Everyone present on a topic (admin:sos or sos:<id>), live. */
export function usePresence(topic: string | null): PresenceMember[] {
  const [members, setMembers] = useState<PresenceMember[]>([]);
  useEffect(() => {
    setMembers([]);
    if (!topic) return;
    return watchPresence(topic, setMembers);
  }, [topic]);
  return members;
}

/** Track `member` on `topic` while both are set. */
export function useTrackPresence(topic: string | null, member: PresenceMember | null) {
  const userId = member?.user_id ?? null;
  const role = member?.role ?? null;
  const name = member?.name ?? null;
  useEffect(() => {
    if (!topic || !userId || !role) return;
    return trackPresence(topic, { user_id: userId, role, name });
  }, [topic, userId, role, name]);
}

/* ------------------------- responder location (viewer) ----------------------- */

export interface ResponderFix {
  position: ResponderPosition;
  /** This device's clock, so staleness doesn't depend on the sender's clock. */
  receivedAt: number;
}

/** Latest position of each responder heading to an SOS. */
/** A responder silent this long is treated as having stopped sharing. */
export const RESPONDER_GONE_MS = 2 * 60 * 1000;

export function useResponderLocations(alertId: string | null) {
  const [responders, setResponders] = useState<Record<string, ResponderFix>>({});
  const [connection, setConnectionState] = useState<Connection>("connecting");
  useEffect(() => {
    setResponders({});
    setConnectionState("connecting");
    if (!alertId) return;
    return listen(
      sosResponderTopic(alertId),
      "responder_location",
      (payload) => {
        const position = parseResponderLocation(payload);
        if (!position) return;
        setResponders((prev) => ({
          ...prev,
          [position.responder_id]: { position, receivedAt: Date.now() },
        }));
      },
      setConnectionState,
    );
  }, [alertId]);
  return { responders, connection };
}

/* ---------------------------- location streaming ----------------------------- */

export interface SharingState {
  sharing: boolean;
  lastSentAt: string | null;
  error: string | null;
  /** The last position that was sent. */
  position: LivePosition | null;
}

const IDLE: SharingState = { sharing: false, lastSentAt: null, error: null, position: null };

/**
 * Stream this device's position on `topic` as `event` every LOCATION_INTERVAL_MS.
 * The newest fix is re-sent even when the device isn't moving, so watchers can
 * tell "standing still" from "gone quiet". The screen is kept on while it runs:
 * a locked phone stops sending. Returns a stop function.
 */
function streamLocation(
  topic: string,
  event: string,
  extra: Payload,
  onState: (patch: Partial<SharingState>) => void,
) {
  const shared = acquire(topic);
  let stopped = false;
  let latest: Omit<LivePosition, "at"> | null = null;
  let wakeLock: { release: () => Promise<void> } | null = null;
  onState({ ...IDLE, sharing: true });

  const send = async () => {
    const fix = latest;
    if (stopped || !fix || !(await shared.ready) || stopped || !shared.channel) return;
    if (shared.connection !== "live") {
      onState({ error: "Reconnecting to live sharing…" });
      return;
    }
    const at = new Date().toISOString();
    const result = await shared.channel.send({
      type: "broadcast",
      event,
      payload: { ...extra, ...fix, at },
    });
    if (stopped) return;
    if (result === "ok") onState({ lastSentAt: at, error: null, position: { ...fix, at } });
    else onState({ error: "Couldn't send your location. Retrying…" });
  };

  const watchId = navigator.geolocation.watchPosition(
    (pos) => {
      const first = latest === null;
      latest = {
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
      };
      // Don't make watchers wait a full interval for the first point.
      if (first) void send();
    },
    (err) => {
      if (!stopped) onState({ error: err.message || "Location unavailable" });
    },
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 },
  );
  const timer = setInterval(() => void send(), LOCATION_INTERVAL_MS);

  void shared.ready.then((ok) => {
    if (!ok && !stopped) onState({ error: "Live sharing couldn't connect" });
  });

  const nav = navigator as Navigator & {
    wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
  };
  const requestWakeLock = () => {
    if (stopped || document.visibilityState !== "visible" || !nav.wakeLock) return;
    void nav.wakeLock
      .request("screen")
      .then((lock) => {
        if (stopped) void lock.release();
        else wakeLock = lock;
      })
      .catch(() => undefined);
  };
  requestWakeLock();
  document.addEventListener("visibilitychange", requestWakeLock);

  return () => {
    stopped = true;
    clearInterval(timer);
    navigator.geolocation.clearWatch(watchId);
    document.removeEventListener("visibilitychange", requestWakeLock);
    void wakeLock?.release().catch(() => undefined);
    release(shared);
    onState(IDLE);
  };
}

const canStream = () => typeof navigator !== "undefined" && Boolean(navigator.geolocation);

/* ------------------------- location sharing (owner) -------------------------- */

let sharingState: SharingState = IDLE;
const sharingListeners = new Set<() => void>();

function setSharing(patch: Partial<SharingState>) {
  sharingState = { ...sharingState, ...patch };
  sharingListeners.forEach((listener) => listener());
}

/** Read the sharing state from anywhere, e.g. the SOS page's indicator. */
export function useLocationSharing(): SharingState {
  return useSyncExternalStore(
    (listener) => {
      sharingListeners.add(listener);
      return () => {
        sharingListeners.delete(listener);
      };
    },
    () => sharingState,
    () => IDLE,
  );
}

/**
 * While `alertId` is set, stream the device position on the SOS channel. Mount
 * it once, high in the tree, so sharing keeps going while the person moves
 * around the app.
 */
export function useBroadcastLocation(alertId: string | null) {
  useEffect(() => {
    if (!alertId || !canStream()) {
      setSharing(IDLE);
      return;
    }
    return streamLocation(sosTopic(alertId), "location", {}, setSharing);
  }, [alertId]);
}

/* ------------------------ location sharing (responder) ----------------------- */

/**
 * While `alertId` and `responderId` are set, stream this admin's position to
 * the person who raised the SOS. Only admins can send on this topic.
 */
export function useShareResponderLocation(alertId: string | null, responderId: string | null) {
  const [state, setState] = useState<SharingState>(IDLE);
  useEffect(() => {
    if (!alertId || !responderId || !canStream()) {
      setState(IDLE);
      return;
    }
    return streamLocation(
      sosResponderTopic(alertId),
      "responder_location",
      { responder_id: responderId },
      (patch) => setState((prev) => ({ ...prev, ...patch })),
    );
  }, [alertId, responderId]);
  return state;
}
