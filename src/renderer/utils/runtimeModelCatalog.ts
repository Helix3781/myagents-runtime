import {
  resolveEffectiveRuntime,
  runtimeSourceForRuntimeType,
  type RuntimeConfig,
  type RuntimeSource,
  type RuntimeType,
} from '../../shared/types/runtime';
import type { AgentRuntimePreference } from '../../shared/integrated-runtimes/identity';
import { agentUsesManagedCodexProvider } from '../../shared/providerExecution';

type AgentRuntimeDefaults = {
  providerId?: string | null;
  runtime?: RuntimeType | null;
  runtimeConfig?: RuntimeConfig | null;
  runtimePreference?: AgentRuntimePreference | null;
};

export type RuntimeModelCatalogIdentity = {
  runtime: RuntimeType;
  source?: RuntimeSource;
};

/**
 * Runtimes whose model list comes from the local CLI's own discovery
 * (`GET /api/runtime/models`), as opposed to a static list or a provider.
 *
 * Every surface that offers a model menu has to agree with this set; the
 * hand-written `runtime === 'codex' || runtime === 'antigravity'` checks that
 * used to be duplicated per component silently blanked the menu for workbuddy.
 */
export const SYSTEM_CLI_MODEL_CATALOG_RUNTIMES = [
  'codex', 'antigravity', 'workbuddy',
] as const satisfies readonly RuntimeType[];

export type SystemCliModelCatalogRuntime = (typeof SYSTEM_CLI_MODEL_CATALOG_RUNTIMES)[number];

export function supportsSystemCliModelCatalog(
  runtime: string | undefined,
): runtime is SystemCliModelCatalogRuntime {
  return !!runtime && (SYSTEM_CLI_MODEL_CATALOG_RUNTIMES as readonly string[]).includes(runtime);
}

export function runtimeModelCatalogPath(
  runtime: RuntimeType,
  source?: RuntimeSource,
  inventoryRevision?: string,
): string {
  const params = new URLSearchParams({ type: runtime });
  if (runtime === 'codex') {
    params.set('source', source ?? 'system-cli');
  }
  if (inventoryRevision) params.set('inventoryRevision', inventoryRevision);
  return `/api/runtime/models?${params.toString()}`;
}

export function resolveRuntimeModelCatalogIdentity(
  runtimeOverride: RuntimeType | undefined,
  runtimeConfig: RuntimeConfig | undefined,
  inheritedIdentity: RuntimeModelCatalogIdentity,
): RuntimeModelCatalogIdentity {
  const runtime = runtimeOverride ?? inheritedIdentity.runtime;
  if (runtime !== 'codex') return { runtime };
  const source = runtimeOverride === undefined
    ? inheritedIdentity.source
    : runtimeConfig?.source;
  return { runtime, source: source ?? 'system-cli' };
}

export function resolveAgentRuntimeModelCatalogIdentity(
  agent: AgentRuntimeDefaults | null | undefined,
  configuredDefaultIntegratedRuntime?: unknown,
): RuntimeModelCatalogIdentity {
  const runtime = resolveEffectiveRuntime(
    agent?.runtime,
    agent?.runtimePreference,
    agent?.runtimeConfig?.source,
    agent?.providerId,
    undefined,
    configuredDefaultIntegratedRuntime,
  );
  if (agentUsesManagedCodexProvider(agent)) {
    return { runtime: 'codex', source: 'managed-provider' };
  }
  const source = runtimeSourceForRuntimeType(runtime, agent?.runtimeConfig?.source);
  return source ? { runtime, source } : { runtime };
}

export function clearRuntimeModelOverride(
  runtimeConfig: RuntimeConfig | undefined,
): RuntimeConfig | undefined {
  if (!runtimeConfig?.model) return runtimeConfig;
  const next = { ...runtimeConfig };
  delete next.model;
  return Object.keys(next).length > 0 ? next : undefined;
}
