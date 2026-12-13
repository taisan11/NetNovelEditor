import { afterEach, beforeEach, expect, test } from "bun:test";
import { createClient, type Client } from "@libsql/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import app from "../server/index";
import { AUTH_COOKIE, signSessionToken } from "../server/auth";
import { migrateDeletedContent } from "../scripts/migrate-deleted-content";

let directory: string;
let client: Client;
let env: Parameters<typeof app.request>[2];
let cookie: string;

const work = { id: "work", title: "private work", pages: 1, plot: "private plot", updatedAt: 100 };
const chapter = { id: "chapter", syosetuId: work.id, title: "private chapter", page: 1, honbun: "private text", updatedAt: 100 };

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "nne-delete-"));
  const url = `file:${join(directory, "test.sqlite")}`;
  client = createClient({ url });
  await client.executeMultiple(`
    CREATE TABLE users (id TEXT PRIMARY KEY, google_id TEXT NOT NULL, email TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE syosetu (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
      title TEXT NOT NULL, pages INTEGER NOT NULL, plot TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL);
    CREATE TABLE chapter (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
      syosetu_id TEXT NOT NULL REFERENCES syosetu(id), title TEXT NOT NULL, page INTEGER NOT NULL, honbun TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL);
    CREATE TABLE account_plans (user_id TEXT PRIMARY KEY, plan TEXT NOT NULL);
    CREATE TABLE user_settings (user_id TEXT PRIMARY KEY, settings TEXT NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO users VALUES ('user', 'google', 'writer@example.com', 1, 1);
  `);
  env = {
    TURSO_URL: url, TURSO_TOKEN: "", JWT_SECRET: "test-secret-at-least-32-bytes-long",
    GOOGLE_ID: "", GOOGLE_SECRET: "", GOOGLE_REDIRECT_URI: "",
    RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
  cookie = `${AUTH_COOKIE}=${await signSessionToken(env.JWT_SECRET, { sub: "user", email: "writer@example.com" })}`;
  expect((await request("/syosetu", "POST", work)).status).toBe(200);
  expect((await request("/chapter", "POST", chapter)).status).toBe(200);
});

afterEach(() => {
  client.close();
  rmSync(directory, { recursive: true, force: true });
});

function request(path: string, method = "GET", body?: unknown) {
  return app.request(`https://editor.example/api/sync${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { Cookie: cookie, "Content-Type": "application/json" },
  }, env);
}

async function expectDeletedChapter() {
  const rows = await client.execute("SELECT title, page, honbun, deleted FROM chapter WHERE id = 'chapter'");
  expect(rows.rows[0]).toMatchObject({ title: "", page: 0, honbun: "", deleted: 1 });
  const response = await request("/snapshot");
  expect((await response.json()).chapters).toEqual([
    expect.objectContaining({ id: chapter.id, syosetuId: work.id, title: "", page: 0, honbun: "", deleted: true }),
  ]);
}

test.each(["delete", "post", "push"])("%s work deletion erases the work and chapter contents", async (mode) => {
  const deletion = { ...work, deleted: true, updatedAt: 101 };
  const response = mode === "delete" ? await request("/syosetu/work", "DELETE")
    : mode === "post" ? await request("/syosetu", "POST", deletion)
    : await request("/push", "POST", { syosetu: [deletion], chapters: [{ ...chapter, updatedAt: 102 }] });
  expect(response.status).toBe(200);
  const rows = await client.execute("SELECT title, pages, plot, deleted FROM syosetu WHERE id = 'work'");
  expect(rows.rows[0]).toMatchObject({ title: "", pages: 0, plot: "", deleted: 1 });
  await expectDeletedChapter();

  const stale = await request("/syosetu", "POST", work);
  expect(await stale.json()).toMatchObject({ winner: "server", server: { title: "", plot: "", deleted: true } });
  expect((await request("/chapter", "POST", { ...chapter, id: "new" })).status).toBe(400);
});

test.each(["delete", "post", "push"])("%s chapter deletion erases only the chapter contents", async (mode) => {
  const deletion = { ...chapter, deleted: true, updatedAt: 101 };
  const response = mode === "delete" ? await request("/chapter/chapter", "DELETE")
    : mode === "post" ? await request("/chapter", "POST", deletion)
    : await request("/push", "POST", { syosetu: [], chapters: [deletion] });
  expect(response.status).toBe(200);
  await expectDeletedChapter();
  expect((await client.execute("SELECT title, plot, deleted FROM syosetu")).rows[0])
    .toMatchObject({ title: work.title, plot: work.plot, deleted: 0 });
});

test("snapshot redacts legacy tombstones and migration scrubs their stored contents idempotently", async () => {
  await client.execute("UPDATE syosetu SET deleted = 1");
  const before = await request("/snapshot");
  const snapshot = await before.json();
  expect(snapshot.syosetu[0]).toMatchObject({ title: "", plot: "", deleted: true });
  expect(snapshot.chapters[0]).toMatchObject({ title: "", honbun: "", deleted: true });
  await migrateDeletedContent(client);
  await expectDeletedChapter();
  const rows = await client.execute("SELECT title, pages, plot, deleted, updated_at FROM syosetu");
  expect(rows.rows[0]).toMatchObject({ title: "", pages: 0, plot: "", deleted: 1, updated_at: 100 });
  const chapters = await client.execute("SELECT updated_at FROM chapter");
  await migrateDeletedContent(client);
  expect((await client.execute("SELECT updated_at FROM chapter")).rows).toEqual(chapters.rows);
});
