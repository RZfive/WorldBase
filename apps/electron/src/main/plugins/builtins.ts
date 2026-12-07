import { createPluginRegistry } from '@worldbase/plugin-sdk'
import { canvasAgentProfiles, canvasAgentTools } from '@worldbase/creative-canvas/agent-contribution'
import { creativeCanvasManifest } from '@worldbase/creative-canvas/manifest'

export const builtinAgentPlugins = createPluginRegistry([
  {
    manifest: creativeCanvasManifest,
    agent: { profiles: canvasAgentProfiles, tools: canvasAgentTools }
  }
])
