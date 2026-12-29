export { createAutomation } from './automation.ts'
export { Automation } from '@lcode/automation-local'
/**
 * `@lcode/lcode-desktop` —— 桌面集束（**装配层**）。
 *
 * 这里是"把实现包拼到一起"的地方：接口包不得依赖实现包（20 §3），
 * 所以 `model-api` 这类边界层需要的能力必须由**集束**注入。
 *
 * 目前承载：
 * - `createDesktopModelFeature()`：模型配置的全套装配（`ctx.llm` + settings + credentials
 *   → 可用的 `model.*`）。桌面主进程经 IPC 薄转发到它。
 */

export { createAgentRuntime } from './agent-runtime.ts'
export { MAX_PACKAGE_BYTES, type ExchangeRequest, type Publisher } from '@lcode/plugin-registry'
export type { AgentRuntime, AgentRuntimeOptions } from './agent-runtime.ts'
export type { LspServerDef } from '@lcode/lsp-local'
export type { McpServerConfig, McpServerStatus } from '@lcode/mcp-local'
export {
  createCodeIndex,
  createCodeSearchTool,
  workspaceKey,
} from '@lcode/code-index-local'
export type {
  CodeIndexOptions,
  CodeIndexService,
  CodeIndexStatus,
  CodeIndexWorkspaceStatus,
  CodeSearchHit,
  CodeSearchInput,
  CodeSearchResult,
  RebuildReport,
} from '@lcode/code-index-local'
export { buildBuiltinPluginCatalog } from './builtin-plugins.ts'
export { discoverAutoLspServers, findExecutable } from './lsp-discovery.ts'
export { BUILTIN_AGENT_PRESETS } from './builtin-presets.ts'
export {
  createLocalAgentPresetSetting,
  SELECTABLE_AGENT_PRESETS,
} from './agent-preset-setting.ts'
export type {
  AgentPresetId,
  AgentPresetSettingService,
  AgentPresetSnapshot,
} from './agent-preset-setting.ts'
export type {
  BuiltinPluginCatalog,
  BuiltinPluginGroup,
  BuiltinPluginMode,
  BuiltinPluginModeId,
  BuiltinPluginModeState,
  BuiltinPluginView,
} from './builtin-plugins.ts'
export { buildUserContent } from './user-content.ts'
export type { ImageAttachmentWriter, SkillSource, UserContentInput } from './user-content.ts'
export { attachmentRefsOf, gcAttachments, putAttachment, readAttachment } from '@lcode/session-api'
export { gcSessionAttachments } from './attachment-gc.ts'
export { importSkill, removeUserSkill, seedBuiltinSkills } from './skill-import.ts'
export type { ImportedSkill } from './skill-import.ts'
export { mergeGitNumstat, parseGitNumstatZ, parseGitStatusZ } from './git-status.ts'
export type { GitFileKind, ParsedGitFile } from './git-status.ts'

export { createDesktopModelFeature, createServices, ensureNativePackageRoot } from './model-feature.ts'
export type {
  CreateServicesOptions,
  DesktopModelFeature,
  DesktopModelFeatureOptions,
  DesktopServices,
} from './model-feature.ts'
export { dailyUsage, studioEffect } from './studio-services.ts'
export type { StudioRef, StudioSlot, StudioSnapshot, UsageRow } from '@lcode/plugin-host'
