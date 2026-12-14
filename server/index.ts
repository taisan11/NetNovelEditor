import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { secureHeaders } from "hono/secure-headers";
import { eq } from "drizzle-orm";
import { makeDb } from "./db";
import { session, rateLimit, requireAuth, validateSessionUser, type SessionContext, type RateLimitBinding } from "./middleware";
import googleAuthApp from "./google-auth";
import { accountPlans, chapter, syosetu, users, userSettings } from "./schema";
import syncApp from "./sync";

interface Bindings {
  TURSO_URL: string;
  TURSO_TOKEN: string;
  JWT_SECRET: string;
  GOOGLE_ID: string;
  GOOGLE_SECRET: string;
  GOOGLE_REDIRECT_URI: string;
  RATE_LIMITER: RateLimitBinding;
}

const app = new Hono<{ Bindings: Bindings; Variables: SessionContext }>();

const requireSameOrigin = createMiddleware(async (c, next) => {
  const origin = c.req.header("Origin");
  if (origin && origin !== new URL(c.req.url).origin) {
    return c.json({ error: "不正なリクエストです" }, 403);
  }
  await next();
});

app.use("/api/*", secureHeaders());
app.use("/api/*", rateLimit);
app.use("/api/*", session);
app.use("/api/auth/*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  await next();
});

app.get("/api/health", (c) => c.json({ ok: true }));
app.route("/api/auth", googleAuthApp);

app.post("/api/auth/signout", requireSameOrigin, (c) => {
  c.var.clearSessionCookie();
  return c.json({ ok: true });
});

app.delete("/api/auth/account", requireSameOrigin, validateSessionUser, requireAuth, async (c) => {
  const userId = c.get("user")!.id;
  try {
    const db = makeDb(c.env.TURSO_URL, c.env.TURSO_TOKEN);
    await db.batch([
      db.delete(chapter).where(eq(chapter.userId, userId)),
      db.delete(syosetu).where(eq(syosetu.userId, userId)),
      db.delete(userSettings).where(eq(userSettings.userId, userId)),
      db.delete(accountPlans).where(eq(accountPlans.userId, userId)),
      db.delete(users).where(eq(users.id, userId)),
    ]);
  } catch {
    return c.json({ error: "アカウントを削除できませんでした" }, 500);
  }

  c.var.clearSessionCookie();
  return c.json({ ok: true });
});

app.get("/api/auth/me", validateSessionUser, (c) => c.json({ user: c.get("user") }));
app.use("/api/sync/*", validateSessionUser);
app.route("/api/sync", syncApp);

export default app;
