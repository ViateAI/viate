export function createConnectionListRefresh() {
  let started = 0;
  let applied = 0;
  let settingsVersion = 0;

  return {
    settingsSaved() {
      settingsVersion += 1;
    },
    async run<T>(load: () => Promise<T>, apply: (list: T) => void): Promise<void> {
      const request = ++started;
      while (request > applied) {
        const version = settingsVersion;
        const list = await load();
        if (request <= applied) return;
        // A successful settings PUT makes this snapshot unsafe, but the refresh
        // may also be reflecting a change to another row. Read again rather than dropping it.
        if (version !== settingsVersion) continue;
        applied = request;
        apply(list);
      }
    },
  };
}
