import { ClientRegistry, MainClient } from '../dist/index.js'
import { memberClient } from '../../plugins/shared/dist/inbox.js'

export const testReader = {
  async getSession({ id, harness }) {
    return { id, harness }
  },
}

// Exercise a serial plugin with deterministic native responses.
const plugin = (factory) => (member, observer) => {
  const backend = factory(member)
  return memberClient(
    observer,
    {
      ...backend,
      run(input) {
        input.ready()
        return backend.run(input)
      },
    },
    testReader,
  )
}

export class ScriptedClients extends ClientRegistry {
  constructor(factory) {
    super(plugin(factory))
  }
  register(role, factory) {
    super.register(role, plugin(factory))
  }
}

export function testMain(run = async () => {}) {
  return new MainClient({ run, async close() {} }, testReader)
}
