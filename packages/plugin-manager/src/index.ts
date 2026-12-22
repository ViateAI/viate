export {
  PluginManager,
  type ListedPlugin,
  type PluginManagerOptions,
  type WorkspaceScanError,
} from "./manager.js";
export {
  loadActivePlugins,
  loadGeneration,
  type LoadedPlugin,
  type PluginLoadFailure,
  type PluginLoadResult,
  type LoadActivePluginsOptions,
} from "./loader.js";
export { defaultDataDir, pluginRoot } from "./paths.js";
export { readState, type InstalledPluginGit, type InstalledPluginRecord, type PluginState } from "./state.js";
export {
  assertSafePackageArg,
  extractSourceSecrets,
  redactInstallerOutput,
  redactSource,
  type PackageArgKind,
} from "./source.js";
export {
  parseGitFragment,
  parseGitRemoteSource,
  resolveGitSource,
  type ParsedGitSource,
} from "./git.js";