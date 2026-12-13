import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Client } from "@libsql/client";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTH_COOKIE, signSessionToken } from "../server/auth";
import { makeDb } from "../server/db";
import app from "../server/index";
import { acceptSettings, getPendingSettings, getSettingsRecord, setSettings } from "../src/settings";
import { getChapterById, getSyosetuById, saveChapter } from "../src/storage";
import { downloadSync, getSyncState, resetLocalSyncMetadata, setSyncAccount, uploadSync } from "../src/sync";
import { resetStorage, seedRecords } from "./helpers";

const origin = "https://editor.example";
let directory: string;
let client: Client;
let env: NonNullable<Parameters<typeof app.request>[2]>;
let cookie: string;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "nne-account-deletion-"));
  env = {
    TURSO_URL: `file:${join(directory, "test.sqlite")}`,
    TURSO_TOKEN: "",
    JWT_SECRET: "test-only-session-secret-at-least-32-bytes",
    GOOGLE_ID: "",
    GOOGLE_SECRET: "",
    GOOGLE_REDIRECT_URI: "",
    RATE_LIMITER: { limit: async () => ({ success: true }) },
  };
  client = makeDb(env.TURSO_URL, env.TURSO_TOKEN).$client;
  await client.executeMultiple(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL);
    CREATE TABLE account_plans (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE user_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE syosetu (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE chapter (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      syosetu_id TEXT NOT NULL REFERENCES syosetu(id) ON DELETE CASCADE
    );
    INSERT INTO users VALUES ('other', 'other@example.com'), ('writer', 'writer@example.com');
  `);
  cookie = `${AUTH_COOKIE}=${await signSessionToken(env.JWT_SECRET, {
    sub: "writer", email: "writer@example.com",
  })}`;
});

afterEach(() => {
  client.close();
  rmSync(directory, { recursive: true, force: true });
});

async function seedCloudData() {
  await client.executeMultiple(`
    INSERT INTO account_plans VALUES ('other'), ('writer');
    INSERT INTO user_settings VALUES ('other'), ('writer');
    INSERT INTO syosetu VALUES ('other-work', 'other'), ('writer-work', 'writer');
    INSERT INTO chapter VALUES
      ('other-chapter', 'other', 'other-work'), ('writer-chapter', 'writer', 'writer-work');
  `);
}

async function expectCloudOwners(...owners: string[]) {
  const users = await client.execute("SELECT id FROM users ORDER BY id");
  expect(users.rows.map((row) => row.id)).toEqual(owners);
  for (const table of ["account_plans", "user_settings", "syosetu", "chapter"]) {
    const { rows } = await client.execute(`SELECT user_id FROM ${table} ORDER BY user_id`);
    expect(rows.map((row) => row.user_id)).toEqual(owners);
  }
}

function deleteAccount(headers?: HeadersInit) {
  return app.request(`${origin}/api/auth/account`, { method: "DELETE", headers }, env);
}

test("account deletion removes only the signed-in user's cloud data and clears the session cookie", async () => {
  await seedCloudData();
  const response = await deleteAccount({ Cookie: cookie, Origin: origin });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(response.headers.get("Set-Cookie")).toContain(`${AUTH_COOKIE}=;`);
  expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
  await expectCloudOwners("other");
});

test("deleting an account with no cloud data invalidates its old JWT on other requests", async () => {
  const headers = { Cookie: cookie };
  expect((await deleteAccount(headers)).status).toBe(200);

  const me = await app.request(`${origin}/api/auth/me`, { headers }, env);
  expect(me.status).toBe(200);
  expect(await me.json()).toEqual({ user: null });

  const sync = await app.request(`${origin}/api/sync/snapshot`, { headers }, env);
  expect(sync.status).toBe(401);
  expect((await deleteAccount(headers)).status).toBe(401);
});

test("account deletion requires authentication", async () => {
  const response = await deleteAccount({ Origin: origin });
  expect(response.status).toBe(401);
  expect(response.headers.has("Set-Cookie")).toBe(false);
});

test("account deletion rejects a foreign origin", async () => {
  await seedCloudData();
  const response = await deleteAccount({ Cookie: cookie, Origin: "https://foreign.example" });
  expect(response.status).toBe(403);
  expect(response.headers.has("Set-Cookie")).toBe(false);
  await expectCloudOwners("other", "writer");
});

test("a database error rolls back all deletes without clearing the session cookie", async () => {
  await seedCloudData();
  await client.execute(`
    CREATE TRIGGER block_account_delete BEFORE DELETE ON users
    BEGIN SELECT RAISE(ABORT, 'test error'); END;
  `);

  const response = await deleteAccount({ Cookie: cookie, Origin: origin });
  expect(response.status).toBe(500);
  expect(response.headers.has("Set-Cookie")).toBe(false);
  await expectCloudOwners("other", "writer");
});

test("re-registering after account deletion uploads existing local works, chapters, and settings", async () => {
  const originalFetch = globalThis.fetch;
  resetStorage();
  setSyncAccount("writer");
  try {
    const { work, chapter } = seedRecords();
    setSettings({ fontSize: 20, lineHeight: 1.8, theme: "dark", verticalWriting: true });
    const settings = getSettingsRecord()!;
    expect(acceptSettings(settings, "writer", settings)).toBe(true);

    globalThis.fetch = mock(async () => Response.json({
      serverTime: 101, syosetu: [], chapters: [],
    })) as typeof fetch;
    expect((await downloadSync()).ok).toBe(true);
    expect(getSyncState().pendingPush).toBe(0);
    expect(getSyncState().lastSyncAt).toBe(101);
    expect(getPendingSettings("writer")).toBeNull();

    expect((await deleteAccount({ Cookie: cookie, Origin: origin })).status).toBe(200);
    setSyncAccount(null);
    resetLocalSyncMetadata("writer");
    expect(getSyosetuById(work.id)).toEqual({ ...work, dirty: true });
    expect(getChapterById(chapter.id)).toEqual({ ...chapter, dirty: true });
    expect(JSON.parse(localStorage.getItem(work.title)!)).toEqual({ ...work, dirty: true });
    expect(JSON.parse(localStorage.getItem(`${work.title}_chapter_${chapter.page}`)!)).toEqual({
      ...chapter, dirty: true,
    });
    expect(getSettingsRecord()).toEqual(settings);
    expect(getPendingSettings("writer")).toEqual(settings);
    setSyncAccount("writer");
    expect(getSyncState().lastSyncAt).toBeNull();

    saveChapter({ ...chapter, honbun: "edited after deletion" });
    setSyncAccount("new-writer");
    expect(getSyncState().pendingPush).toBe(3);
    globalThis.fetch = mock(async (input, init) => {
      expect(String(input)).toBe("/api/sync/push");
      const body = JSON.parse(String(init?.body));
      expect(body.syosetu).toEqual([expect.objectContaining({ id: work.id, plot: work.plot })]);
      expect(body.chapters).toEqual([expect.objectContaining({
        id: chapter.id, syosetuId: work.id, honbun: "edited after deletion",
      })]);
      expect(body.settings).toEqual(settings);
      return Response.json({
        results: {
          syosetu: [{ id: work.id, winner: "client" }],
          chapters: [{ id: chapter.id, winner: "client" }],
        },
        settings: body.settings,
      });
    }) as typeof fetch;
    expect(await uploadSync()).toMatchObject({ ok: true, pushedSyosetu: 1, pushedChapters: 1 });
    expect(getSyncState().pendingPush).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
    setSyncAccount(null);
  }
});

test("resetting sync metadata preserves newer work and chapter edits saved in another tab", () => {
  const persisted = resetStorage();
  const { work, chapter } = seedRecords();
  const chapterKey = `${work.title}_chapter_${chapter.page}`;
  const editedWork = { ...work, plot: "newer plot", updatedAt: work.updatedAt + 1 };
  const editedChapter = { ...chapter, honbun: "newer manuscript", updatedAt: chapter.updatedAt + 1 };
  persisted.setItem(work.title, JSON.stringify(editedWork));
  persisted.setItem(chapterKey, JSON.stringify(editedChapter));
  expect(getSyosetuById(work.id)).toEqual(work);
  expect(getChapterById(chapter.id)).toEqual(chapter);

  resetLocalSyncMetadata("writer");

  const pendingWork = { ...editedWork, dirty: true };
  const pendingChapter = { ...editedChapter, dirty: true };
  expect(JSON.parse(persisted.getItem(work.title)!)).toEqual(pendingWork);
  expect(JSON.parse(persisted.getItem(chapterKey)!)).toEqual(pendingChapter);
  expect(getSyosetuById(work.id)).toEqual(pendingWork);
  expect(getChapterById(chapter.id)).toEqual(pendingChapter);
});

test("resetting sync metadata does not recreate records removed in another tab", () => {
  const persisted = resetStorage();
  const { work, chapter } = seedRecords();
  persisted.clear();

  resetLocalSyncMetadata("writer");

  expect(persisted.length).toBe(0);
  expect(getSyosetuById(work.id)).toBeNull();
  expect(getChapterById(chapter.id)).toBeNull();
});

test("a failed sync metadata write does not replace the latest persisted manuscript", () => {
  const persisted = resetStorage();
  const { work } = seedRecords();
  const editedWork = { ...work, plot: "newer plot", updatedAt: work.updatedAt + 1 };
  persisted.setItem(work.title, JSON.stringify(editedWork));
  persisted.failWrite = (key) => key === work.title;

  expect(() => resetLocalSyncMetadata("writer")).toThrow("Storage full");

  expect(JSON.parse(persisted.getItem(work.title)!)).toEqual(editedWork);
  expect(getSyosetuById(work.id)).toEqual(editedWork);
});
