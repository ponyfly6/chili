import type { ModelRouter } from "@chili/core";
import type { ModelSelection, SessionId } from "@chili/protocol";
import { findKnownModel } from "@chili/providers";
import type { EventStore } from "@chili/store";
import { AGENT_CONTROL_TOOLS, DEFAULT_CODING_TOOLS } from "@chili/tools";
import { resolveHostRuntimeModelSelection } from "./model.js";

interface RootToolExposure {
  delegationEnabled(sessionId: SessionId): Promise<boolean>;
  defaultModel: ModelSelection | undefined;
  modelRouter?: ModelRouter;
}

export function createHostToolExposure(store: Pick<EventStore, "sessions">, root?: RootToolExposure) {
  return {
    eagerTools: DEFAULT_CODING_TOOLS,
    async requiredTools({ sessionId, modelSelection }: { sessionId: SessionId; modelSelection?: ModelSelection }): Promise<string[]> {
      const names: string[] = [];
      if (root) {
        names.push("delegation_status", "delegation_set");
        if (await supportsImages(modelSelection ?? root.defaultModel, root.modelRouter)) names.push("read_image");
        if (await root.delegationEnabled(sessionId)) return [...names, ...AGENT_CONTROL_TOOLS];
      }
      const sessions = await store.sessions();
      if (sessions.some((session) => session.agent && (session.id === sessionId || session.agent.parentSessionId === sessionId))) {
        names.push(...AGENT_CONTROL_TOOLS);
      }
      return names;
    },
  };
}

async function supportsImages(selection?: ModelSelection, router?: ModelRouter): Promise<boolean> {
  if (!router) {
    const current = selection && resolveHostRuntimeModelSelection(selection);
    return current !== undefined && findKnownModel(current.provider, current.model)?.inputCapabilities?.includes("image") === true;
  }
  const catalog = await router.listModels?.() ?? [];
  const current = selection
    ? catalog.find((model) => model.provider === selection.provider && model.model === selection.model)
    : catalog.find((model) => model.default);
  return current?.inputCapabilities?.includes("image") === true;
}
