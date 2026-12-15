import { afterEach, beforeEach, expect, test } from "bun:test";
import { createClient, type Client } from "@libsql/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import app from "../server/index";
import { AUTH_COOKIE, signSessionToken } from "../server/auth";

let directory: string;
let client: Client;
let env: Parameters<typeof app.request>[2];
let cookie: string;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "nne-snapshot-"));
  const url = `file:${join(directory, "test.sqlite")}`;
  client = createClient({ url });
  await client.executeMultiple(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (
      id TEXT PRIMARY KEY, google_id TEXT NOT NULL UNIQUE, email TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE account_plans (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      plan TEXT NOT NULL DEFAULT 'free'
    );
    CREATE TABLE user_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      settings TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE syosetu (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL, pages INTEGER NOT NULL DEFAULT 0, plot TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE chapter (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      syosetu_id TEXT NOT NULL REFERENCES syosetu(id) ON DELETE CASCADE,
      title TEXT NOT NULL, page INTEGER NOT NULL, honbun TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO users VALUES ('writer', 'google', 'writer@example.com', 1, 1);
  `);
  env = {
    TURSO_URL: url, TURSO_TOKEN: "", JWT_SECRET: "test-secret-at-least-32-bytes-long",
    GOOGLE_ID: "", GOOGLE_SECRET: "", GOOGLE_REDIRECT_URI: "",
    RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
  cookie = `${AUTH_COOKIE}=${await signSessionToken(env.JWT_SECRET, {
    sub: "writer", email: "writer@example.com",
  })}`;
});

afterEach(() => {
  client.close();
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // Windows may keep the temporary SQLite file locked briefly after close.
  }
});

function request(path: string, init: RequestInit = {}) {
  return app.request(`https://editor.example/api/sync${path}`, {
    ...init,
    headers: { Cookie: cookie, "Content-Type": "application/json", ...init.headers },
  }, env);
}

test("snapshot supports ETag revalidation and changes its ETag when cloud data changes", async () => {
  const first = await request("/snapshot");
  expect(first.status).toBe(200);
  const etag = first.headers.get("ETag");
  const firstData = await first.json();
  expect(etag).toBeTruthy();
  expect(first.headers.get("Cache-Control")).toBe("no-store");
  expect(first.headers.get("X-Server-Time")).toBeTruthy();

  const cached = await request("/snapshot", { headers: { "If-None-Match": etag! } });
  expect(cached.status).toBe(304);
  expect(await cached.text()).toBe("");
  expect(cached.headers.get("ETag")).toBe(etag);
  expect(Number(cached.headers.get("X-Server-Time"))).toBeGreaterThan(0);

  const unchanged = await request("/snapshot");
  expect(unchanged.headers.get("ETag")).toBe(etag);
  expect((await unchanged.json()).serverTime).toBeGreaterThan(firstData.serverTime);

  const created = await request("/syosetu", {
    method: "POST",
    body: JSON.stringify({
      id: "new-work", title: "new", pages: 0, plot: "",
      createdAt: 100, updatedAt: 101, deleted: false,
    }),
  });
  expect(created.status).toBe(200);

  const changed = await request("/snapshot", { headers: { "If-None-Match": etag! } });
  expect(changed.status).toBe(200);
  expect(changed.headers.get("ETag")).not.toBe(etag);
  expect((await changed.json()).syosetu).toHaveLength(1);
});
