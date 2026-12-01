// Runs inside the final ego-browser CLI invocation. Labels are only handles
// for finish(); target IDs and Ego's origin metadata decide ownership.
export function finishTabsCode(initial: string[] | undefined, created: Iterable<string>) {
  return `
    const initial = ${JSON.stringify(initial ?? null)};
    const created = new Set(${JSON.stringify([...created])});
    let keep = 'all';
    try {
      const tabs = await task.tabs();
      if (initial !== null) {
        const existing = new Set(initial);
        for (const tab of tabs) {
          // Recover a creation even if its CLI action failed or was cancelled
          // before returning its receipt. User-created tabs have unknown origin.
          if (tab.targetId && tab.openedBy === 'agent' && !existing.has(tab.targetId)) created.add(tab.targetId);
        }
      }
      const managed = tabs.filter(tab => tab.label);
      kept = managed.filter(tab => !created.has(tab.targetId)).map(({label, targetId}) => ({label, targetId}));
      if (kept.length !== managed.length) keep = kept.map(tab => tab.label);
    } finally {
      await task.finish({keep});
    }`;
}
