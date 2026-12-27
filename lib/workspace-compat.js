/**
 * Workspace directory compatibility across DSH 0.3 and 0.4.
 *
 * DSH 0.4 stores directories in a Workspace's default environment and removes
 * `Workspace.path`. DSH 0.3 and earlier expose the directory as `workspace.path`.
 */

/**
 * Resolve one Workspace's main directory without letting a malformed workspace
 * break a larger workspace listing.
 *
 * @param registry - Workspace registry, possibly from an older Host.
 * @param workspace - one Workspace record.
 * @param fallback - directory already known by the caller.
 * @returns the main directory, or undefined when neither source has one.
 */
export function workspaceMainDirectory(registry, workspace, fallback) {
  const environmentId = workspace?.defaultEnvironmentId
  if (
    environmentId !== undefined
    && environmentId !== null
    && environmentId !== ''
  ) {
    let environments
    try {
      environments = registry?.environments
    } catch {
      environments = undefined
    }
    if (typeof environments?.mainDirectory === 'function') {
      try {
        const directory = environments.mainDirectory(environmentId)
        if (typeof directory === 'string' && directory !== '') return directory
      } catch {
        // The environment can be missing or unreadable; try the legacy field.
      }
    }
  }
  if (typeof workspace?.path === 'string' && workspace.path !== '') return workspace.path
  return typeof fallback === 'string' && fallback !== '' ? fallback : undefined
}

/**
 * Find an existing Workspace registered for a directory.
 *
 * DSH 0.4 provides `resolveByPath`; older registries only expose their list.
 * Both paths resolve directories through the same compatibility helper.
 *
 * @param registry - Workspace registry.
 * @param target - fully qualified directory path.
 * @returns the matching Workspace, or undefined.
 */
export async function findWorkspaceByDirectory(registry, target) {
  if (registry === undefined || registry === null) return undefined
  if (typeof registry.resolveByPath === 'function') {
    try {
      const found = await registry.resolveByPath(target)
      if (found !== undefined && found !== null) return found
    } catch {
      // Fall through to the read-only list comparison.
    }
  }
  if (typeof registry.list !== 'function') return undefined
  try {
    return registry.list().find(workspace => workspaceMainDirectory(registry, workspace) === target)
  } catch {
    return undefined
  }
}
