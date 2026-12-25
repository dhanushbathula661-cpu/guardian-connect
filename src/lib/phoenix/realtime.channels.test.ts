import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Channel manager behaviour against a fake Supabase client: each call to
 * supabase.channel() makes a fake channel whose join outcome the test decides.
 */
type Status = "SUBSCRIBED" | "CHANNEL_ERROR" | "TIMED_OUT";

interface FakeChannel {
  topic: string;
  emit: (event: string, payload: Record<string, unknown>) => void;
  join: (status: Status) => void;
  removed: boolean;
}

const made: FakeChannel[] = [];

vi.mock("@/integrations/supabase/client", () => {
  const supabase = {
    channel(topic: string) {
      const broadcast: ((m: Record<string, unknown>) => void)[] = [];
      let onStatus: ((s: Status, e?: Error) => void) | null = null;
      const fake: FakeChannel & Record<string, unknown> = {
        topic,
        removed: false,
        emit: (event, payload) => broadcast.forEach((h) => h({ event, payload })),
        join: (status) => onStatus?.(status),
        on(type: string, _filter: unknown, handler: (m: Record<string, unknown>) => void) {
          if (type === "broadcast") broadcast.push(handler);
          return fake;
        },
        subscribe(cb: (s: Status, e?: Error) => void) {
          onStatus = cb;
          return fake;
        },
        presenceState: () => ({}),
        track: () => Promise.resolve("ok"),
        untrack: () => Promise.resolve("ok"),
        send: () => Promise.resolve("ok"),
      };
      made.push(fake);
      return fake;
    },
    removeChannel(channel: FakeChannel) {
      channel.removed = true;
      return Promise.resolve("ok");
    },
  };
  return { supabase };
});

const { listen } = await import("./realtime");

/** Let queued promise callbacks (open() awaits `leaving`) run. */
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe("channel manager join retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5); // no jitter
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    made.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries a failed first join with backoff, then goes live", async () => {
    const states: string[] = [];
    const received: unknown[] = [];
    const off = listen(
      "announcements",
      "announcement",
      (p) => received.push(p),
      (c) => states.push(c),
    );
    await flush();
    expect(made).toHaveLength(1);

    // Attempt 1 refused: the dead channel is removed and a retry is queued.
    made[0]!.join("CHANNEL_ERROR");
    await flush();
    expect(made[0]!.removed).toBe(true);
    expect(states.at(-1)).toBe("connecting");

    // Nothing happens before the 1s backoff...
    await vi.advanceTimersByTimeAsync(999);
    expect(made).toHaveLength(1);
    // ...then attempt 2 starts.
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(made).toHaveLength(2);

    // Attempt 2 times out on the server side; the next wait is 2s.
    made[1]!.join("TIMED_OUT");
    await flush();
    await vi.advanceTimersByTimeAsync(1999);
    expect(made).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(made).toHaveLength(3);

    // Attempt 3 joins: live, and the original handler still receives events.
    made[2]!.join("SUBSCRIBED");
    await flush();
    expect(states.at(-1)).toBe("live");
    made[2]!.emit("announcement", { hello: 1 });
    expect(received).toEqual([{ hello: 1 }]);

    off();
  });

  it("shows failed after repeated failures but keeps retrying", async () => {
    const states: string[] = [];
    const off = listen(
      "admin:sos",
      "raised",
      () => undefined,
      (c) => states.push(c),
    );
    await flush();

    // Waits of 1s, 2s, 4s: short of the 15s join timeout, so each attempt
    // fails only when we say so.
    for (const wait of [1000, 2000, 4000]) {
      made.at(-1)!.join("CHANNEL_ERROR");
      await flush();
      await vi.advanceTimersByTimeAsync(wait);
      await flush();
    }
    expect(states).toContain("failed");
    expect(made.length).toBe(4); // still trying

    made.at(-1)!.join("SUBSCRIBED");
    await flush();
    expect(states.at(-1)).toBe("live");
    off();
  });

  it("stops retrying once nobody is listening", async () => {
    const off = listen("sos-chat:x", "message", () => undefined);
    await flush();
    made[0]!.join("CHANNEL_ERROR");
    await flush();
    off(); // last user leaves while a retry is pending
    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(made).toHaveLength(1);
  });

  it("ignores late callbacks from a discarded attempt", async () => {
    const states: string[] = [];
    const off = listen(
      "sos:y",
      "status",
      () => undefined,
      (c) => states.push(c),
    );
    await flush();
    const first = made[0]!;
    first.join("CHANNEL_ERROR");
    await flush();
    first.join("SUBSCRIBED"); // stale: must not mark the topic live
    expect(states.at(-1)).toBe("connecting");
    off();
  });
});
