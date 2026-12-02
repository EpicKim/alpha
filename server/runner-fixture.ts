import { Runner } from './runner'

// Deterministic supervisor for tests focused on workers, tools, or persistence.
export class TestRunner extends Runner {
  constructor(store: ConstructorParameters<typeof Runner>[0], execute: ConstructorParameters<typeof Runner>[1]) {
    super(store, execute, async ({ ready }) => ready.length
      ? { assignments: ready.map(id => ({ id })) } : { fulfilled: true, report: '测试运行结束。' })
  }
}
