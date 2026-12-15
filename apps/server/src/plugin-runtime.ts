import { watch, type FSWatcher } from "node:fs";
import type { FastifyBaseLogger } from "fastify";
import {
  loadGeneration,
  pluginRoot,
  type LoadedPlugin,
  type PluginLoadFailure,
  type PluginManager,
} from "@viateai/plugin-manager";
import type { ProviderHandler } from "@viateai/sdk";
import { pluginLoggerFromFastify } from "./plugin-log.js";

export const PLUGIN_POLL_MS = 2_000;
const DEBOUNCE_MS = 250;
const MAX_CATCH_UP_ATTEMPTS = 4;

export type PluginReloadResult = {
  generation: string | null;
  plugins: LoadedPlugin[];
  failures: PluginLoadFailure[];
};

export type PluginReloadListener = (result: PluginReloadResult) => void | Promise<void>;

/**
 * One mutable provider registry shared by routing, admin views, keepalive and
 * subscription scheduling. A reload imports the whole new generation before it
 * touches the map, then swaps synchronously, so requests already holding a
 * handler finish on the old generation while new lookups see the new one.
 */
export class PluginRuntime {
  readonly providers = new Map<string, ProviderHandler>();
  readonly failures: PluginLoadFailure[] = [];
  generation: string | null = null;

  private readonly manager: PluginManager;
  private readonly log: FastifyBaseLogger;
  private readonly listeners: PluginReloadListener[] = [];
  private current: PluginReloadResult = { generation: null, plugins: [], failures: [] };
  private queue: Promise<PluginReloadResult> = Promise.resolve(this.current);
  private loadedOnce = false;
  private watcher: FSWatcher | undefined;
  private poll: NodeJS.Timeout | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private syncing = false;

  constructor(options: { manager: PluginManager; log: FastifyBaseLogger }) {
    this.manager = options.manager;
    this.log = options.log;
  }

  subscribe(listener: PluginReloadListener): void {
    this.listeners.push(listener);
  }

  reload(): Promise<PluginReloadResult> {
    const run = this.queue.then(
      () => this.apply(),
      () => this.apply(),
    );
    this.queue = run;
    return run;
  }

  /** Watches the plugin root so a CLI change lands without a restart. */
  start(): void {
    if (this.watcher || this.poll) {
      return;
    }
    try {
      this.watcher = watch(pluginRoot(this.manager.dataDir), { recursive: true }, () => {
        this.scheduleSync(DEBOUNCE_MS);
      });
      this.watcher.on("error", (error) => {
        this.log.warn({ err: error }, "plugin watch failed; polling stays active");
      });
    } catch (error) {
      this.log.warn({ err: error }, "plugin watch unavailable; polling stays active");
    }
    this.poll = setInterval(() => this.scheduleSync(0), PLUGIN_POLL_MS);
    this.poll.unref();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.poll) {
      clearInterval(this.poll);
      this.poll = undefined;
    }
    if (this.debounce) {
      clearTimeout(this.debounce);
      this.debounce = undefined;
    }
  }

  private scheduleSync(delayMs: number): void {
    if (this.debounce) {
      return;
    }
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      void this.sync();
    }, delayMs);
    this.debounce.unref();
  }

  private async sync(): Promise<void> {
    if (this.syncing) {
      return;
    }
    this.syncing = true;
    try {
      if ((await this.manager.activeGeneration()) === this.generation) {
        return;
      }
      const result = await this.reload();
      this.log.info(
        {
          generation: result.generation,
          plugins: result.plugins.map((plugin) => plugin.id),
          pluginFailures: result.failures.map((failure) => failure.name),
        },
        "plugin generation reloaded",
      );
    } catch (error) {
      this.log.error({ err: error }, "plugin generation reload failed");
    } finally {
      this.syncing = false;
    }
  }

  private async apply(): Promise<PluginReloadResult> {
    await this.manager.initialize();
    let result: PluginReloadResult | null = null;
    for (let attempt = 0; attempt < MAX_CATCH_UP_ATTEMPTS; attempt++) {
      const generation = await this.manager.activeGeneration();
      if (this.loadedOnce && generation === this.generation) {
        return this.current;
      }
      const loaded = await loadGeneration(this.manager, generation, {
        log: pluginLoggerFromFastify(this.log),
      });
      this.providers.clear();
      for (const plugin of loaded.plugins) {
        this.providers.set(plugin.id, plugin.provider);
      }
      this.failures.splice(0, this.failures.length, ...loaded.failures);
      this.generation = loaded.generation;
      this.current = loaded;
      this.loadedOnce = true;
      result = loaded;
      await this.notify(loaded);
      if ((await this.manager.activeGeneration()) === generation) {
        break;
      }
    }
    await this.manager
      .pruneGenerations([this.generation])
      .catch((error: unknown) => this.log.warn({ err: error }, "plugin generation cleanup failed"));
    return result ?? this.current;
  }

  private async notify(result: PluginReloadResult): Promise<void> {
    for (const listener of this.listeners) {
      try {
        await listener(result);
      } catch (error) {
        this.log.error({ err: error, generation: result.generation }, "plugin reload listener failed");
      }
    }
  }
}