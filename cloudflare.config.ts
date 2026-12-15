import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "netnoveleditor",
    entrypoint: "./server/index.ts",
    compatibilityDate: "2026-06-01",
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    domains: ["nne.taisan11.dev"],
    observability: {
      enabled: true,
    },
    env: {
      // 危険だけどURLだけでは最悪大丈夫だからまぁいっか
      TURSO_URL: bindings.text("libsql://netnoveleditor-nne-taisan11.aws-ap-northeast-1.turso.io"),
      GOOGLE_REDIRECT_URI: bindings.text("https://nne.taisan11.dev/api/auth/google/callback"),
      GOOGLE_ID: bindings.secret(),
      GOOGLE_SECRET: bindings.secret(),
      JWT_SECRET: bindings.secret(),
      TURSO_TOKEN: bindings.secret(),
      RATE_LIMITER: bindings.rateLimit({
        namespace: "1001",
        simple: {
          limit: 30,
          period: 60,
        },
      }),
    },
  },
});
