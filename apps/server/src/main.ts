import { loadActivePlugins, PluginManager } from "@viateai/plugin-manager";
import { createApp, registerApp } from "./app.js";
import { loadConfig } from "./config.js";
import { loadPaymentRuntime } from "./payments.js";
import { pluginLoggerFromFastify } from "./plugin-log.js";
import { AdminStore } from "./store.js";
import { createModelPriceCatalog } from "./model-prices.js";

const config = loadConfig();
const payments = loadPaymentRuntime();
const manager = new PluginManager({ dataDir: config.dataDir });
const app = createApp({ trustProxy: config.trustProxy });
if (process.env.VIATE_ADMIN_PASSWORD || process.env.VIATE_ADMIN_EMAIL || process.env.VIATE_ADMIN_ACCOUNT_PASSWORD) {
  app.log.warn("legacy VIATE_ADMIN_* credentials are ignored; see administrator access in README.md");
}
const loaded = await loadActivePlugins(manager, { log: pluginLoggerFromFastify(app.log) });
const store = await AdminStore.open(config.dataDir);
if (!store.hasActiveAdmin()) {
  app.log.info("no active account has an administrator grant; see administrator access in README.md");
}
const modelPrices = createModelPriceCatalog({
  store,
  log: {
    error(obj: unknown, msg?: string) {
      app.log.error(obj, msg);
    },
  },
});
await registerApp(app, {
  providers: loaded.plugins.map((plugin) => plugin.provider),
  pluginFailures: loaded.failures,
  pluginManager: manager,
  store,
  adminUiDist: config.adminUiDist,
  modelPrices,
  userMaxInflight: config.userMaxInflight,
  connectionMaxInflight: config.connectionMaxInflight,
  logPayloads: config.logPayloads,
  requestLogRetentionMs: config.requestLogRetentionMs,
  requestLogPayloadRetentionMs: config.requestLogPayloadRetentionMs,
  publicUrl: config.publicUrl,
  payments,
});
if (payments.setup.state === "invalid") {
  app.log.error({ problems: payments.setup.problems }, "epay configuration is incomplete");
}
await modelPrices.start();

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  app.log.info({ signal }, "shutting down");

  try {
    modelPrices.stop();
    await app.close();
    store.close();
    process.exit(0);
  } catch (error) {
    app.log.error({ err: error }, "shutdown failed");
    process.exit(1);
  }
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

try {
  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    {
      plugins: loaded.plugins.map((plugin) => plugin.id),
      pluginFailures: loaded.failures.map((failure) => failure.name),
    },
    "viate server started",
  );
} catch (error) {
  app.log.error({ err: error }, "failed to listen");
  modelPrices.stop();
  store.close();
  process.exit(1);
}
