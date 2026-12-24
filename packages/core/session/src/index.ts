export { uiProofsOf, type UiProof, type UiEntry } from './ui-proof.ts'
export type {
  TaskSpec,
  TaskReview,
  TaskProgress,
  WorkerAcceptance,
  WorkerCheck,
  TurnEndReason,
  ApprovalResult,
  CardType,
  AgentStatus,
  SessionRole,
  RequestHeaderReason,
  ApprovalAction,
  ApprovalBasis,
  ApprovalPathImpact,
  Impact,
  ContentBlock,
  UserMessage,
  AssistantMessage,
  ToolResultMessage,
  ModelMessage,
  TokenUsage,
  TodoItem,
  PlanArtifact,
  StreamChunk,
  EpochHeader,
  RequestProjectionSnapshot,
  RequestToolSnapshot,
  RequestContext,
  SessionEventMap,
  SessionEventType,
  SurfaceOp,
  SessionEventEnvelope,
  SessionEvent,
  EventInput,
  AppendedEvent,
} from './types.ts'
export { SURFACE_EVENT_TYPES, isSurfaceEventType } from './types.ts'

export type { SurfaceItem, VisibleSurfaceItem } from './surface.ts'
export { deriveSurfaceItems, deriveVisibleSurfaceItems, deriveMessages, deriveEventMessage, withoutRewoundTurns } from './surface.ts'

export type { TurnMarker, RequestProjectionOptions } from './projection.ts'
export { deriveTurnMarkers, deriveRequestItems, isUserPrompt } from './projection.ts'
export { mapRequestImages, missingRequestImage, requestImageKey } from './request-images.ts'
export { deriveResumePoint, resumableEnd } from './resume.ts'
export { deriveChatTodos, deriveDeliverables, deriveTaskProgress, isTaskCheckCommand } from './task-progress.ts'

export type { SessionService, SessionHandle } from './session.ts'
export { InMemorySessionStore } from './session.ts'
