import type { Plugin } from "@opencode/plugin"
import type { AgentCatalog, AgentDescriptor } from "../core/ports"

/**
 * Host adapter for the project agent catalog. Nothing else in the engine imports the
 * OpenCode SDK; tests use a fake AgentCatalog. The catalog is used to validate worker
 * assignments and to show names/descriptions in the board UI.
 */
export class OpenCodeAgentCatalog implements AgentCatalog {
  private readonly ctx: Plugin.Context

  constructor(ctx: Plugin.Context) {
    this.ctx = ctx
  }

  async list(directory?: string): Promise<AgentDescriptor[]> {
    const input = directory ? { location: { directory } } : {}
    const output = await this.ctx.agent.list(input)
    const data = Array.isArray(output?.data) ? output.data : []
    return data.map((agent) => {
      const descriptor: AgentDescriptor = {
        id: String(agent.id),
        name: String(agent.name || agent.id),
        mode: String(agent.mode),
        hidden: agent.hidden === true,
      }
      if (typeof agent.description === "string" && agent.description.trim()) {
        descriptor.description = agent.description.trim()
      }
      if (agent.model) {
        descriptor.model = {
          providerID: String(agent.model.providerID),
          id: String(agent.model.id),
          ...(agent.model.variant ? { variant: String(agent.model.variant) } : {}),
        }
      }
      return descriptor
    })
  }
}

export function createAgentCatalog(ctx: Plugin.Context): AgentCatalog {
  return new OpenCodeAgentCatalog(ctx)
}
