import "dotenv/config";
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { createEsiClient, errorLimitFloor } from "../src/lib/esi.js";
import { enableMockTimers } from "./test-output.js";

const testAppUrl = process.env.APP_URL?.trim() || "https://app.example.test";

// Run `body` with the env createEsiClient needs (User-Agent build), restoring it
// afterwards so these tests stay independent of ambient process env.
async function withEsiEnv(body: () => Promise<void>): Promise<void> {
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  try {
    await body();
  } finally {
    if (originalContactEmail === undefined) delete process.env.CONTACT_EMAIL;
    else process.env.CONTACT_EMAIL = originalContactEmail;
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
  }
}

test("ESI client retries a transient 5xx and then succeeds", async () => {
  await withEsiEnv(async () => {
    const db = new Database(":memory:");
    migrate(db);
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) return new Response("gateway timeout", { status: 504, statusText: "Gateway Timeout" });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };

    try {
      const esi = createEsiClient(db, { fetchImpl, serverErrorBackoffMs: 1 });
      const data = await esi.getJson<{ ok: boolean }>("/latest/status/?datasource=tranquility", { store: false });
      assert.deepEqual(data, { ok: true });
      const stats = esi.getStats();
      assert.equal(stats.network_requests, 2, "1 original + 1 retried request");
      assert.equal(stats.retry_count, 1);
    } finally {
      db.close();
    }
  });
});

test("ESI client retries a 5xx three times, waiting 1x, 2x and 4x the base, then throws", async (t) => {
  await withEsiEnv(async () => {
    const db = new Database(":memory:");
    migrate(db);
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("gateway timeout", { status: 504, statusText: "Gateway Timeout" });
    };
    enableMockTimers(t, { apis: ["setTimeout"] });
    const flush = async () => {
      for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    try {
      const esi = createEsiClient(db, { fetchImpl, serverErrorBackoffMs: 100 });
      const pending = esi.getJson("/latest/status/?datasource=tranquility", { store: false });
      const rejection = assert.rejects(pending, /ESI 504/);
      await flush();
      assert.equal(calls, 1);
      // Each retry goes out only when its own wait has passed: 100, then 200, then 400 ms.
      for (const [waitMs, callsAfter] of [[100, 2], [200, 3], [400, 4]] as const) {
        t.mock.timers.tick(waitMs - 1);
        await flush();
        assert.equal(calls, callsAfter - 1, `retry ${callsAfter - 1} waits ${waitMs} ms`);
        t.mock.timers.tick(1);
        await flush();
        assert.equal(calls, callsAfter);
      }
      await rejection;
      const stats = esi.getStats();
      assert.equal(stats.network_requests, 4, "original + 3 retries, and no fifth request");
      assert.equal(stats.retry_count, 3);
      assert.equal(calls, 4);
    } finally {
      db.close();
    }
  });
});

test("ESI client pauses for the error-limit reset while a full wave of in-flight requests can still fail", async (t) => {
  await withEsiEnv(async () => {
    const db = new Database(":memory:");
    migrate(db);
    // 15 requests run at once by default, so the floor is 20: after a response reporting 19
    // errors left, 14 more failures already in flight still leave 5. Before: the floor was 10,
    // a 5xx at 15 left was retried after the 1 ms backoff, and 15 in flight could reach a 420.
    assert.equal(errorLimitFloor(), 20);
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("service unavailable", {
          status: 503,
          statusText: "Service Unavailable",
          headers: { "x-esi-error-limit-remain": "15", "x-esi-error-limit-reset": "41" }
        });
      }
      return new Response(JSON.stringify({ players: 21_000 }), {
        status: 200,
        headers: { "x-esi-error-limit-remain": "99", "x-esi-error-limit-reset": "41" }
      });
    };
    enableMockTimers(t, { apis: ["setTimeout"] });
    const flush = async () => {
      for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    try {
      const esi = createEsiClient(db, { fetchImpl, serverErrorBackoffMs: 1 });
      const pending = esi.getJson("/latest/status/?datasource=tranquility", { store: false });
      await flush();
      assert.equal(calls, 1);
      t.mock.timers.tick(40_999);
      await flush();
      assert.equal(calls, 1, "the retry waits for the 41 s error-limit window");
      t.mock.timers.tick(1);
      await flush();
      assert.equal(calls, 2);
      assert.deepEqual(await pending, { players: 21_000 });
    } finally {
      db.close();
    }
  });
});

test("the error-limit floor follows ESI_FETCH_CONCURRENCY and never drops under 10", () => {
  const original = process.env.ESI_FETCH_CONCURRENCY;
  try {
    process.env.ESI_FETCH_CONCURRENCY = "50";
    assert.equal(errorLimitFloor(), 55);
    process.env.ESI_FETCH_CONCURRENCY = "1";
    assert.equal(errorLimitFloor(), 10);
  } finally {
    if (original === undefined) delete process.env.ESI_FETCH_CONCURRENCY;
    else process.env.ESI_FETCH_CONCURRENCY = original;
  }
});

test("ESI client waits for the error-limit reset before retrying a 5xx when the budget is nearly spent", async (t) => {
  await withEsiEnv(async () => {
    const db = new Database(":memory:");
    migrate(db);
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("service unavailable", {
          status: 503,
          statusText: "Service Unavailable",
          headers: { "x-esi-error-limit-remain": "4", "x-esi-error-limit-reset": "37" }
        });
      }
      return new Response(JSON.stringify({ players: 21_000 }), {
        status: 200,
        headers: { "x-esi-error-limit-remain": "99", "x-esi-error-limit-reset": "37" }
      });
    };
    enableMockTimers(t, { apis: ["setTimeout"] });
    const flush = async () => {
      for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    try {
      const esi = createEsiClient(db, { fetchImpl, serverErrorBackoffMs: 1 });
      const pending = esi.getJson("/latest/status/?datasource=tranquility", { store: false });
      await flush();
      assert.equal(calls, 1);
      // Before: the retry went out after the 1 ms backoff, into a window with 4 errors left.
      t.mock.timers.tick(36_999);
      await flush();
      assert.equal(calls, 1, "the 5xx retry waits for the 37 s error-limit window");
      t.mock.timers.tick(1);
      await flush();
      assert.equal(calls, 2);
      assert.deepEqual(await pending, { players: 21_000 });
      assert.equal(esi.getStats().retry_count, 1);
    } finally {
      db.close();
    }
  });
});

test("ESI client keeps its 429 retries apart from its 5xx retries", async (t) => {
  await withEsiEnv(async () => {
    const db = new Database(":memory:");
    migrate(db);
    // Market history answered 429 (rate limited, Retry-After 1 s) and then a 502 before the
    // history arrived. The 429 must not use up a 5xx retry.
    const replies: Array<() => Response> = [
      () => new Response("rate limited", { status: 429, statusText: "Too Many Requests", headers: { "retry-after": "1" } }),
      () => new Response("bad gateway", { status: 502, statusText: "Bad Gateway" }),
      () => new Response(JSON.stringify([{ date: "2026-12-02", average: 5.1, volume: 1_000_000 }]), { status: 200 })
    ];
    let calls = 0;
    const fetchImpl: typeof fetch = async () => replies[calls++]!();
    enableMockTimers(t, { apis: ["setTimeout"] });
    const flush = async () => {
      for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    try {
      const esi = createEsiClient(db, { fetchImpl, serverErrorBackoffMs: 1 });
      const pending = esi.getJson("/latest/markets/10000002/history/?datasource=tranquility&type_id=34", { store: false });
      await flush();
      t.mock.timers.tick(1_000);
      await flush();
      t.mock.timers.tick(1);
      await flush();
      assert.deepEqual(await pending, [{ date: "2026-12-02", average: 5.1, volume: 1_000_000 }]);
      assert.equal(calls, 3);
      assert.equal(esi.getStats().retry_count, 2);
    } finally {
      db.close();
    }
  });
});

/** Capture the client's console.warn JSON lines while `body` runs. */
async function captureWarnings(body: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const lines: Array<Record<string, unknown>> = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => {
    lines.push(JSON.parse(String(message)) as Record<string, unknown>);
  };
  try {
    await body();
  } finally {
    console.warn = originalWarn;
  }
  return lines;
}

function connectionReset(): Error {
  // What undici's fetch throws when the socket drops: TypeError("fetch failed") with the cause.
  return new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
}

test("ESI client retries a transport failure once, logs it, and counts it apart from status retries", async () => {
  await withEsiEnv(async () => {
    const db = new Database(":memory:");
    migrate(db);
    const methods: Array<string | undefined> = [];
    let calls = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      calls += 1;
      methods.push(init?.method);
      if (calls === 1) throw connectionReset();
      return new Response(JSON.stringify([{ type_id: 34, average: 4.1 }]), { status: 200 });
    };

    try {
      const esi = createEsiClient(db, { fetchImpl, serverErrorBackoffMs: 1 });
      let data: unknown;
      const warnings = await captureWarnings(async () => {
        data = await esi.getJson("/latest/markets/prices/?datasource=tranquility", { store: false });
      });
      assert.deepEqual(data, [{ type_id: 34, average: 4.1 }]);
      const stats = esi.getStats();
      assert.equal(stats.network_requests, 2);
      assert.equal(stats.transport_retries, 1);
      assert.equal(stats.retry_count, 0, "a transport retry is not a status retry");
      // Only idempotent GETs: the client never sets a method.
      assert.deepEqual(methods, [undefined, undefined]);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0]?.event, "transport_retry");
      assert.equal(warnings[0]?.retry, 1);
      assert.equal(warnings[0]?.of, 1);
      assert.equal(warnings[0]?.error, "fetch failed");
      assert.equal(warnings[0]?.cause, "read ECONNRESET");
      assert.match(String(warnings[0]?.url), /\/latest\/markets\/prices\//);
    } finally {
      db.close();
    }
  });
});

test("ESI client throws the second transport failure instead of retrying again", async () => {
  await withEsiEnv(async () => {
    const db = new Database(":memory:");
    migrate(db);
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      throw connectionReset();
    };

    try {
      const esi = createEsiClient(db, { fetchImpl, serverErrorBackoffMs: 1 });
      await captureWarnings(async () => {
        await assert.rejects(esi.getJson("/latest/markets/prices/?datasource=tranquility", { store: false }), /fetch failed/);
      });
      assert.equal(calls, 2);
      assert.equal(esi.getStats().transport_retries, 1);
    } finally {
      db.close();
    }
  });
});

test("ESI client transport retry does not use up the 5xx retry", async () => {
  await withEsiEnv(async () => {
    const db = new Database(":memory:");
    migrate(db);
    const replies: Array<() => Response> = [
      () => {
        throw connectionReset();
      },
      () => new Response("bad gateway", { status: 502, statusText: "Bad Gateway" }),
      () => new Response(JSON.stringify({ players: 21_000 }), { status: 200 })
    ];
    let calls = 0;
    const fetchImpl: typeof fetch = async () => replies[calls++]!();

    try {
      const esi = createEsiClient(db, { fetchImpl, serverErrorBackoffMs: 1 });
      let data: unknown;
      await captureWarnings(async () => {
        data = await esi.getJson("/latest/status/?datasource=tranquility", { store: false });
      });
      assert.deepEqual(data, { players: 21_000 });
      const stats = esi.getStats();
      assert.equal(stats.network_requests, 3);
      assert.equal(stats.transport_retries, 1);
      assert.equal(stats.retry_count, 1);
    } finally {
      db.close();
    }
  });
});

test("ESI client retries a body that fails mid-read once", async () => {
  await withEsiEnv(async () => {
    const db = new Database(":memory:");
    migrate(db);
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('[{"order_id":1'));
            controller.error(new Error("other side closed"));
          }
        });
        return new Response(body, { status: 200 });
      }
      return new Response(JSON.stringify([{ order_id: 1 }]), { status: 200 });
    };

    try {
      const esi = createEsiClient(db, { fetchImpl, serverErrorBackoffMs: 1 });
      let data: unknown;
      const warnings = await captureWarnings(async () => {
        data = await esi.getJson("/latest/markets/10000002/orders/?datasource=tranquility&page=1", { store: false });
      });
      assert.deepEqual(data, [{ order_id: 1 }]);
      assert.equal(calls, 2);
      assert.equal(warnings[0]?.event, "transport_retry");
      assert.equal(warnings[0]?.error, "other side closed");
    } finally {
      db.close();
    }
  });
});

test("ESI client does not retry an ordinary 4xx", async () => {
  await withEsiEnv(async () => {
    const db = new Database(":memory:");
    migrate(db);
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: "Type not found!" }), { status: 404, statusText: "Not Found" });
    };

    try {
      const esi = createEsiClient(db, { fetchImpl, serverErrorBackoffMs: 1 });
      await assert.rejects(esi.getJson("/latest/markets/10000002/history/?type_id=1", { store: false }), /^Error: ESI 404/);
      assert.equal(calls, 1);
      assert.equal(esi.getStats().transport_retries, 0);
      assert.equal(esi.getStats().retry_count, 0);
    } finally {
      db.close();
    }
  });
});
