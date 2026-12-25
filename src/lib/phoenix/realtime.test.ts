import { describe, expect, it } from "vitest";
import {
  retryDelay,
  acceptRead,
  laterRead,
  createThrottle,
  mergeMessage,
  parsePresenceMember,
  parseRead,
  parseResponderLocation,
  parseTyping,
  readUpTo,
  sosResponderTopic,
  uniqueMembers,
  parseAdminSos,
  parseAnnouncement,
  parseLocation,
  parseMessage,
  parseStatus,
  sosChatTopic,
  sosTopic,
} from "./realtime";

describe("parseAnnouncement", () => {
  const valid = {
    id: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
    title: "Storm warning",
    body: "Stay indoors tonight.",
    severity: "warning",
    created_by: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    created_at: "2026-12-21T10:00:00.000Z",
  };

  it("accepts a valid announcement", () => {
    expect(parseAnnouncement(valid)).toEqual(valid);
  });

  it("rejects an unknown severity", () => {
    expect(parseAnnouncement({ ...valid, severity: "panic" })).toBeNull();
  });

  it("rejects an overlong title", () => {
    expect(parseAnnouncement({ ...valid, title: "x".repeat(121) })).toBeNull();
  });

  it("rejects a bad uuid", () => {
    expect(parseAnnouncement({ ...valid, id: "not-a-uuid" })).toBeNull();
    expect(parseAnnouncement({ ...valid, created_by: "nope" })).toBeNull();
  });

  it("rejects a missing body", () => {
    const { body: _body, ...rest } = valid;
    expect(parseAnnouncement(rest)).toBeNull();
  });
});

const at = "2026-12-18T10:00:00.000Z";
const id = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";

describe("parseLocation", () => {
  it("accepts a valid fix", () => {
    expect(parseLocation({ latitude: 17.4, longitude: 78.5, accuracy: 12, at })).toEqual({
      latitude: 17.4,
      longitude: 78.5,
      accuracy: 12,
      at,
    });
  });

  it("rejects non-numeric or out-of-range coordinates", () => {
    expect(parseLocation({ latitude: "17.4", longitude: 78.5, at })).toBeNull();
    expect(parseLocation({ latitude: 91, longitude: 78.5, at })).toBeNull();
    expect(parseLocation({ latitude: 17.4, longitude: -181, at })).toBeNull();
    expect(parseLocation({ latitude: Number.NaN, longitude: 78.5, at })).toBeNull();
  });

  it("rejects a missing or invalid timestamp", () => {
    expect(parseLocation({ latitude: 17.4, longitude: 78.5 })).toBeNull();
    expect(parseLocation({ latitude: 17.4, longitude: 78.5, at: "yesterday-ish" })).toBeNull();
  });

  it("drops a bad accuracy instead of rejecting the fix", () => {
    expect(parseLocation({ latitude: 1, longitude: 2, accuracy: -5, at })?.accuracy).toBeNull();
    expect(parseLocation({ latitude: 1, longitude: 2, accuracy: "far", at })?.accuracy).toBeNull();
  });
});

describe("parseStatus", () => {
  it("accepts known statuses only", () => {
    expect(parseStatus({ status: "RESPONDING", at })).toEqual({ status: "RESPONDING", at });
    expect(parseStatus({ status: "HACKED", at })).toBeNull();
    expect(parseStatus({ status: "RESOLVED" })).toBeNull();
  });
});

describe("parseAdminSos", () => {
  it("accepts a valid event", () => {
    expect(parseAdminSos({ id, status: "ACTIVE", emergency_type: "MEDICAL", at })).toEqual({
      id,
      status: "ACTIVE",
      emergency_type: "MEDICAL",
      at,
    });
  });

  it("rejects ids that aren't UUIDs, so they can't be turned into paths", () => {
    expect(
      parseAdminSos({ id: "../../auth?redirect=https://evil.example", status: "ACTIVE", at }),
    ).toBeNull();
    expect(parseAdminSos({ id: 42, status: "ACTIVE", at })).toBeNull();
  });

  it("falls back to GENERAL for an unknown emergency type", () => {
    expect(
      parseAdminSos({ id, status: "ACTIVE", emergency_type: "<b>x</b>", at })?.emergency_type,
    ).toBe("GENERAL");
    expect(
      parseAdminSos({ id, status: "ACTIVE", emergency_type: { a: 1 }, at })?.emergency_type,
    ).toBe("GENERAL");
  });
});

describe("sosTopic", () => {
  it("builds the per-SOS channel name", () => {
    expect(sosTopic(id)).toBe(`sos:${id}`);
  });
});

describe("parseMessage", () => {
  const valid = {
    id: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
    sender_id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
    sender_role: "admin",
    text: "Help is on the way.",
    at: "2026-12-22T10:00:00.000Z",
  };

  it("accepts a valid message", () => {
    expect(parseMessage(valid)).toEqual(valid);
  });

  it("trims surrounding whitespace", () => {
    expect(parseMessage({ ...valid, text: "  hi  " })?.text).toBe("hi");
  });

  it("accepts exactly 500 characters and rejects 501", () => {
    expect(parseMessage({ ...valid, text: "x".repeat(500) })).not.toBeNull();
    expect(parseMessage({ ...valid, text: "x".repeat(501) })).toBeNull();
  });

  it("rejects empty or whitespace-only text", () => {
    expect(parseMessage({ ...valid, text: "" })).toBeNull();
    expect(parseMessage({ ...valid, text: "   \n " })).toBeNull();
  });

  it("rejects an unknown role", () => {
    expect(parseMessage({ ...valid, sender_role: "owner" })).toBeNull();
  });

  it("rejects bad ids, non-string text and bad times", () => {
    expect(parseMessage({ ...valid, id: "nope" })).toBeNull();
    expect(parseMessage({ ...valid, sender_id: 42 })).toBeNull();
    expect(parseMessage({ ...valid, text: 42 })).toBeNull();
    expect(parseMessage({ ...valid, at: "yesterday" })).toBeNull();
  });

  it("drops extra fields", () => {
    expect(parseMessage({ ...valid, html: "<b>x</b>" })).toEqual(valid);
  });
});

describe("sosChatTopic", () => {
  it("is separate from the location topic", () => {
    const id = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
    expect(sosChatTopic(id)).toBe(`sos-chat:${id}`);
    expect(sosChatTopic(id)).not.toBe(sosTopic(id));
  });
});

const A = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const B = "2b3c4d5e-6f70-4b8c-9d0e-1f2a3b4c5d6e";
const M1 = "3c4d5e6f-7081-4c9d-8e1f-2a3b4c5d6e7f";
const M2 = "4d5e6f70-8192-4dae-9f20-3b4c5d6e7f80";
const M3 = "5e6f7081-92a3-4ebf-8031-4c5d6e7f8091";

describe("createThrottle", () => {
  it("allows one call per interval", () => {
    let t = 0;
    const allow = createThrottle(2000, () => t);
    expect(allow()).toBe(true);
    t = 500;
    expect(allow()).toBe(false);
    t = 1999;
    expect(allow()).toBe(false);
    t = 2000;
    expect(allow()).toBe(true);
    t = 2100;
    expect(allow()).toBe(false);
    t = 4000;
    expect(allow()).toBe(true);
  });
});

describe("parseTyping", () => {
  it("accepts a valid event and rejects bad ones", () => {
    expect(parseTyping({ sender_id: A, at })).toEqual({ sender_id: A, at });
    expect(parseTyping({ sender_id: "x", at })).toBeNull();
    expect(parseTyping({ sender_id: A, at: "soon" })).toBeNull();
  });
});

describe("parseRead", () => {
  it("accepts a valid event and rejects bad ones", () => {
    const valid = { sender_id: A, last_message_id: M1, at };
    expect(parseRead(valid)).toEqual(valid);
    expect(parseRead({ ...valid, last_message_id: "latest" })).toBeNull();
    expect(parseRead({ ...valid, sender_id: 7 })).toBeNull();
    expect(parseRead({ sender_id: A, at })).toBeNull();
  });
});

describe("readUpTo", () => {
  const msg = (id: string, sender_id: string, at: string) =>
    ({ id, sender_id, sender_role: "user", text: "x", at }) as const;
  const list = [
    msg(M1, A, "2026-12-22T10:00:00.000Z"),
    msg(M2, B, "2026-12-22T10:01:00.000Z"),
    msg(M3, A, "2026-12-22T10:02:00.000Z"),
  ];

  it("returns my newest message at or before the one they read", () => {
    expect(readUpTo(list, A, M2)).toBe(M1);
    expect(readUpTo(list, A, M3)).toBe(M3);
  });

  it("returns null when nothing of mine was read or the id is unknown", () => {
    expect(readUpTo(list, B, M1)).toBeNull();
    expect(readUpTo(list, A, "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b")).toBeNull();
    expect(readUpTo(list, null, M3)).toBeNull();
  });
});

describe("mergeMessage", () => {
  const msg = (id: string, at: string) =>
    ({ id, sender_id: A, sender_role: "user", text: "x", at }) as const;

  it("orders by time and ignores duplicates", () => {
    const late = msg(M2, "2026-12-22T10:05:00.000Z");
    const early = msg(M1, "2026-12-22T10:00:00.000Z");
    const merged = mergeMessage([late], early);
    expect(merged.map((m) => m.id)).toEqual([M1, M2]);
    expect(mergeMessage(merged, early)).toBe(merged);
  });
});

describe("parseResponderLocation", () => {
  const valid = { responder_id: A, latitude: 17.4, longitude: 78.5, accuracy: 12, at };

  it("accepts a valid position", () => {
    expect(parseResponderLocation(valid)).toEqual(valid);
  });

  it("needs a responder id and a valid position", () => {
    expect(parseResponderLocation({ ...valid, responder_id: "me" })).toBeNull();
    expect(parseResponderLocation({ ...valid, latitude: 91 })).toBeNull();
    expect(parseResponderLocation({ ...valid, at: "now" })).toBeNull();
  });

  it("uses its own topic, separate from the owner's location", () => {
    expect(sosResponderTopic(M1)).toBe(`sos-responder:${M1}`);
    expect(sosResponderTopic(M1)).not.toBe(sosTopic(M1));
  });
});

describe("presence", () => {
  it("parses members and drops bad ones", () => {
    expect(parsePresenceMember({ user_id: A, role: "admin", name: " Asha " })).toEqual({
      user_id: A,
      role: "admin",
      name: "Asha",
    });
    expect(parsePresenceMember({ user_id: A, role: "admin" })?.name).toBeNull();
    expect(parsePresenceMember({ user_id: A, role: "root" })).toBeNull();
    expect(parsePresenceMember(null)).toBeNull();
  });

  it("counts each person once across tabs", () => {
    const state = {
      k1: [{ user_id: A, role: "admin", name: "Asha" }],
      k2: [{ user_id: A, role: "admin", name: "Asha" }],
      k3: [{ user_id: B, role: "admin", name: null }, { junk: true }],
    };
    expect(uniqueMembers(state).map((m) => m.user_id)).toEqual([A, B]);
  });
});

describe("acceptRead", () => {
  const owner = A;
  const admin = B;
  const otherAdmin = M1;
  const read = (sender_id: string) => ({ sender_id, last_message_id: M2, at });

  it("lets the owner see reads from responders only", () => {
    const me = { userId: owner, ownerId: owner };
    expect(acceptRead(read(admin), me)).toBe(true);
    expect(acceptRead(read(owner), me)).toBe(false);
  });

  it("lets a responder see reads from the owner only", () => {
    const me = { userId: admin, ownerId: owner };
    expect(acceptRead(read(owner), me)).toBe(true);
    expect(acceptRead(read(otherAdmin), me)).toBe(false);
    expect(acceptRead(read(admin), me)).toBe(false);
  });

  it("ignores reads before we know who we are", () => {
    expect(acceptRead(read(owner), { userId: null, ownerId: owner })).toBe(false);
    expect(acceptRead(read(owner), { userId: admin, ownerId: null })).toBe(false);
  });
});

describe("laterRead", () => {
  const msg = (id: string, minute: number) =>
    ({
      id,
      sender_id: A,
      sender_role: "user",
      text: "x",
      at: `2026-12-22T10:0${minute}:00.000Z`,
    }) as const;
  const list = [msg(M1, 0), msg(M2, 1), msg(M3, 2)];

  it("moves forward but never back", () => {
    expect(laterRead(list, null, M1)).toBe(M1);
    expect(laterRead(list, M1, M3)).toBe(M3);
    expect(laterRead(list, M3, M2)).toBe(M3);
  });

  it("ignores ids it doesn't know", () => {
    expect(laterRead(list, M2, "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b")).toBe(M2);
  });
});

describe("retryDelay", () => {
  const mid = () => 0.5; // no jitter

  it("doubles from 1s and caps at 30s", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((n) => retryDelay(n, mid))).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000,
    ]);
  });

  it("jitters within ±20%", () => {
    expect(retryDelay(3, () => 0)).toBe(3200);
    expect(retryDelay(3, () => 1)).toBe(4800);
    expect(retryDelay(10, () => 1)).toBe(36000);
  });

  it("treats attempt 0 or less like the first", () => {
    expect(retryDelay(0, mid)).toBe(1000);
  });
});
