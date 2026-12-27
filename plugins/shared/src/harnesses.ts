import {
  readHarnessConfig,
  resolveConfig,
  executionConfig,
  delegationDisabled,
  type HarnessConfig,
  type ResolvedHarnessConfig,
  type Playbook,
} from '@compforge/teamwork'

export type PluginHarnessConfig = ResolvedHarnessConfig &
  ({ native: true } | { native: false; command: string[] })

/** @spec Only host configuration can supply launch arguments and environment.
 * @case id=native-name,desc=two names select the host type,expect=independent native clients
 * @link docs/harness.md#角色配置
 */
export async function resolveHarnesses(
  playbook: Playbook,
  host: string,
  options: {
    nativeEnv?: boolean
    file?: string
    adapters?: ReadonlyMap<string, () => string[] | undefined>
  } = {},
) {
  const { file, adapters } = options
  const { harnesses, roles } = await readHarnessConfig(file)
  const resolved = new Map<string, PluginHarnessConfig>()
  for (const role of playbook.roles.values()) {
    const key = playbook.name + '/' + role.id
    if (Object.hasOwn(roles, key)) role.config = { ...role.config, ...executionConfig(roles[key]) }
    if (delegationDisabled(playbook, role)) continue
    const name = role.config.harness ?? 'native'
    const configured = harnesses.get(name)
    if (!configured && name !== 'native' && name !== host && !adapters?.has(name))
      throw new Error(key + ' references unknown harness ' + name)
    const harness: HarnessConfig = configured ?? { name, type: name === 'native' ? host : name }
    const { type, env } = harness
    const command = type === host ? undefined : (harness.command ?? adapters?.get(type)?.())
    const target = resolveConfig({ ...harness, command })
    if (type !== host) {
      if (!command)
        throw new Error(
          key +
            ' requires an ACP command for harness ' +
            name +
            '. Install the ' +
            type +
            ' adapter or set command in ~/.teamwork/config.json',
        )
      resolved.set(role.id, { ...target, native: false, command })
    } else {
      if (!options.nativeEnv && env && Object.keys(env).length)
        throw new Error(
          key + ' cannot isolate env for native ' + host.toUpperCase() + ' harness ' + name,
        )
      resolved.set(role.id, { ...target, native: true })
    }
  }
  return resolved
}
