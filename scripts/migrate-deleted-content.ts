import { createClient, type Client } from "@libsql/client";

export async function migrateDeletedContent(client: Client): Promise<void> {
  await client.batch([
    `UPDATE chapter
      SET title = '', page = 0, honbun = '',
        updated_at = CASE WHEN deleted = 1 THEN updated_at ELSE MAX(updated_at + 1, (
          SELECT syosetu.updated_at FROM syosetu
          WHERE syosetu.id = chapter.syosetu_id AND syosetu.user_id = chapter.user_id
        )) END,
        deleted = 1
      WHERE deleted = 1 OR EXISTS (
        SELECT 1 FROM syosetu WHERE syosetu.id = chapter.syosetu_id
        AND syosetu.user_id = chapter.user_id AND syosetu.deleted = 1
      )`,
    "UPDATE syosetu SET title = '', pages = 0, plot = '' WHERE deleted = 1",
  ], "write");
}

if (import.meta.main) {
  const url = process.env.TURSO_URL;
  if (!url) throw new Error("TURSO_URL を設定してください");
  if (!process.argv.includes("--confirm")) {
    throw new Error("対象DBを確認し、--confirm を付けて実行してください");
  }
  const client = createClient({ url, authToken: process.env.TURSO_TOKEN });
  try {
    await migrateDeletedContent(client);
    console.log("削除済みの作品・話の内容を消去しました。");
  } finally {
    client.close();
  }
}
