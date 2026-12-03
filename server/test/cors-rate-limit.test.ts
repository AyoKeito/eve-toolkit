import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { registerHealthRoutes } from "../src/api/health.js";
import { readRateLimitMax, registerApiRateLimit, registerCors } from "../src/lib/cors.js";

test("read rate limit ignores spoofed X-Forwarded-For when trustProxy is disabled", async () => {
  const app = Fastify({ trustProxy: false });
  await registerCors(app);
  await registerApiRateLimit(app);
  app.get("/api/ping", async () => ({ ok: true }));

  for (let index = 0; index < 180; index += 1) {
    const response = await app.inject({
      method: "GET",
      url: "/api/ping",
      headers: { "x-forwarded-for": `203.0.113.${index}` }
    });
    assert.equal(response.statusCode, 200);
  }

  const limited = await app.inject({
    method: "GET",
    url: "/api/ping",
    headers: { "x-forwarded-for": "203.0.113.250" }
  });
  assert.equal(limited.statusCode, 429);
  assert.ok(limited.headers["retry-after"]);
  assert.equal(limited.headers["x-ratelimit-limit"], "180");

  await app.close();
});

test("cors allows diagnostic client ids and exposes request ids", async () => {
  const app = Fastify({ trustProxy: false });
  await registerCors(app);
  app.get("/api/ping", async (_request, reply) => {
    reply.header("X-Request-Id", "req_test123456789");
    return { ok: true };
  });

  const options = await app.inject({
    method: "OPTIONS",
    url: "/api/ping",
    headers: { "access-control-request-headers": "X-EVE-Client-Id" }
  });
  assert.equal(options.statusCode, 204);
  assert.match(String(options.headers["access-control-allow-headers"]), /X-EVE-Client-Id/);
  assert.match(String(options.headers["access-control-expose-headers"]), /X-Request-Id/);

  const response = await app.inject({ method: "GET", url: "/api/ping" });
  assert.match(String(response.headers["access-control-expose-headers"]), /X-Request-Id/);

  await app.close();
});

test("read rate limit max can be overridden from environment", async () => {
  const original = process.env.API_READ_RATE_LIMIT_MAX;
  process.env.API_READ_RATE_LIMIT_MAX = "3";
  const app = Fastify({ trustProxy: false });
  await registerCors(app);
  await registerApiRateLimit(app);
  app.get("/api/ping", async () => ({ ok: true }));

  try {
    assert.equal(readRateLimitMax(), 3);
    for (let index = 0; index < 3; index += 1) {
      const response = await app.inject({ method: "GET", url: "/api/ping" });
      assert.equal(response.statusCode, 200);
    }

    const limited = await app.inject({ method: "GET", url: "/api/ping" });
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.headers["x-ratelimit-limit"], "3");
  } finally {
    if (original === undefined) delete process.env.API_READ_RATE_LIMIT_MAX;
    else process.env.API_READ_RATE_LIMIT_MAX = original;
    await app.close();
  }
});

test("non-api routes are not read-rate limited", async () => {
  const app = Fastify();
  await registerCors(app);
  await registerApiRateLimit(app);
  app.get("/status", async () => ({ ok: true }));

  for (let index = 0; index < 185; index += 1) {
    const response = await app.inject({ method: "GET", url: "/status" });
    assert.equal(response.statusCode, 200);
  }

  await app.close();
});

test("unconfigured GET API routes still receive the shared read rate limit", async () => {
  const app = Fastify({ trustProxy: false });
  await registerCors(app);
  await registerApiRateLimit(app);
  app.get("/api/accidental", async () => ({ ok: true }));

  for (let index = 0; index < 180; index += 1) {
    const response = await app.inject({ method: "GET", url: "/api/accidental" });
    assert.equal(response.statusCode, 200);
  }

  const limited = await app.inject({ method: "GET", url: "/api/accidental" });
  assert.equal(limited.statusCode, 429);

  await app.close();
});

test("LP-prefixed API routes receive the shared read rate limit", async () => {
  const app = Fastify({ trustProxy: false });
  await registerCors(app);
  await registerApiRateLimit(app);
  app.get("/lp/api/ping", async () => ({ ok: true }));

  for (let index = 0; index < 180; index += 1) {
    const response = await app.inject({ method: "GET", url: "/lp/api/ping" });
    assert.equal(response.statusCode, 200);
  }

  const limited = await app.inject({ method: "GET", url: "/lp/api/ping" });
  assert.equal(limited.statusCode, 429);

  await app.close();
});

test("POST /api/refresh is rate-limited after sustained flooding from one IP", async () => {
  const app = Fastify({ trustProxy: false });
  await registerCors(app);
  await registerApiRateLimit(app);
  // Stub the refresh route — auth is irrelevant for the rate-limit test
  app.post("/api/refresh", async (_request, reply) => reply.status(401).send({ error: "unauthorized" }));

  let limited = false;
  for (let index = 0; index <= 180; index += 1) {
    const response = await app.inject({ method: "POST", url: "/api/refresh" });
    if (response.statusCode === 429) {
      limited = true;
      assert.ok(response.headers["retry-after"], "retry-after header present on 429");
      break;
    }
  }
  assert.ok(limited, "POST /api/refresh should be rate-limited after flooding");

  await app.close();
});

/** Run `body` with API_READ_RATE_LIMIT_MAX set to `max`, restoring the previous value after. */
async function withReadLimit(max: number, body: () => Promise<void>): Promise<void> {
  const original = process.env.API_READ_RATE_LIMIT_MAX;
  process.env.API_READ_RATE_LIMIT_MAX = String(max);
  try {
    await body();
  } finally {
    if (original === undefined) delete process.env.API_READ_RATE_LIMIT_MAX;
    else process.env.API_READ_RATE_LIMIT_MAX = original;
  }
}

test("one client has one read budget across routes, the / and /lp mounts, HEAD and POST", async () => {
  await withReadLimit(8, async () => {
    const db = new Database(":memory:");
    migrate(db);
    const app = Fastify({ trustProxy: false });
    await registerCors(app);
    await registerApiRateLimit(app);
    // The real health route, mounted twice as index.ts mounts the LP routes; it used to carry a
    // per-route config, which gave GET, HEAD and each mount a budget of its own.
    await registerHealthRoutes(app, db);
    await app.register(async (scoped) => registerHealthRoutes(scoped, db), { prefix: "/lp" });
    app.get("/api/offers/top", async () => ({ rows: [] }));
    app.post("/api/refresh", async (_request, reply) => reply.status(401).send({ error: "unauthorized" }));

    const spread = [
      { method: "GET", url: "/api/health" },
      { method: "HEAD", url: "/api/health" },
      { method: "GET", url: "/lp/api/health" },
      { method: "HEAD", url: "/lp/api/health" },
      { method: "GET", url: "/api/health?fresh=1" },
      { method: "GET", url: "/api/offers/top?n=100" },
      { method: "HEAD", url: "/api/offers/top" },
      { method: "POST", url: "/api/refresh" }
    ] as const;
    try {
      for (const request of spread) {
        const response = await app.inject(request);
        assert.notEqual(response.statusCode, 429, `${request.method} ${request.url} is within the shared budget`);
        assert.equal(response.headers["x-ratelimit-limit"], "8");
      }
      for (const request of spread) {
        const response = await app.inject(request);
        assert.equal(response.statusCode, 429, `${request.method} ${request.url} spends the same exhausted budget`);
      }
      // Another client still has its whole budget.
      const other = await app.inject({ method: "GET", url: "/lp/api/health", remoteAddress: "198.51.100.7" });
      assert.equal(other.statusCode, 200);
    } finally {
      await app.close();
      db.close();
    }
  });
});

test("behind the proxy the budget is keyed on the address nginx forwards, not on the proxy", async () => {
  await withReadLimit(2, async () => {
    // TRUST_PROXY=1: nginx overwrites X-Forwarded-For with the client address it took from
    // CF-Connecting-IP (deploy/nginx/eve.conf), and every request reaches the app from nginx.
    const app = Fastify({ trustProxy: true });
    await registerCors(app);
    await registerApiRateLimit(app);
    app.get("/api/ping", async () => ({ ok: true }));
    const from = (client: string) =>
      app.inject({ method: "GET", url: "/api/ping", remoteAddress: "172.18.0.1", headers: { "x-forwarded-for": client } });
    try {
      assert.equal((await from("203.0.113.10")).statusCode, 200);
      assert.equal((await from("203.0.113.10")).statusCode, 200);
      assert.equal((await from("203.0.113.10")).statusCode, 429);
      assert.equal((await from("203.0.113.11")).statusCode, 200, "a second client behind the same proxy has its own budget");
    } finally {
      await app.close();
    }
  });
});

test("an IPv6 client has one budget for its whole /64; IPv4 clients on a dual-stack socket keep one each", async () => {
  await withReadLimit(2, async () => {
    const app = Fastify({ trustProxy: true });
    await registerCors(app);
    await registerApiRateLimit(app);
    app.get("/api/ping", async () => ({ ok: true }));
    const from = (client: string) =>
      app.inject({ method: "GET", url: "/api/ping", remoteAddress: "172.18.0.1", headers: { "x-forwarded-for": client } });
    try {
      // Rotating addresses inside one /64 does not buy a fresh budget.
      assert.equal((await from("2001:db8:1:2::a")).statusCode, 200);
      assert.equal((await from("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).statusCode, 200);
      assert.equal((await from("2001:db8:1:2::ffff")).statusCode, 429);
      assert.equal((await from("2001:db8:1:3::a")).statusCode, 200, "the next /64 is another client");
      // ::ffff:a.b.c.d is an IPv4 client; its /64 (::) would put every IPv4 client in one bucket.
      assert.equal((await from("::ffff:203.0.113.10")).statusCode, 200);
      assert.equal((await from("::ffff:203.0.113.10")).statusCode, 200);
      assert.equal((await from("::ffff:203.0.113.11")).statusCode, 200);
      assert.equal((await from("203.0.113.10")).statusCode, 429, "the same IPv4 client however it is written");
    } finally {
      await app.close();
    }
  });
});

test("an API route that sets its own rate limit is refused at registration", async () => {
  const app = Fastify();
  await registerApiRateLimit(app);
  await assert.rejects(async () => {
    app.get("/api/own-budget", { config: { rateLimit: { max: 5 } } }, async () => ({ ok: true }));
    await app.ready();
  }, /sets config\.rateLimit/);
  await app.close().catch(() => undefined);
});
