// SessionController preserves requestId as rpcId for delivery and deduplication.
// The local tool reserves this prefix; other owner RPCs carry no transport provenance.
const LOCAL_COLLABORATION_PREFIX = 'local-op:';
// A step-local context notice, not a plugin:<name> wake-up request. The
// latter has independent admission/lineage rules for autonomous deliveries.
export const CONTINUITY_SOURCE = 'harness-task-continuity';
export const isContinuityNotice = source => source?.kind === CONTINUITY_SOURCE && source.form === 'notice';

export const localCollaborationRequestId = operationId => `${LOCAL_COLLABORATION_PREFIX}${operationId}`;
export const isLocalCollaboration = source => source?.kind === 'user'
  && typeof source.rpcId === 'string' && source.rpcId.startsWith(LOCAL_COLLABORATION_PREFIX);
export const isForeignSource = source => source?.principal !== undefined && source.principal?.kind !== 'owner';
export const isDirectOwnerInput = source => source?.kind === 'user'
  && typeof source.rpcId === 'string' && source.rpcId.length > 0
  && !isForeignSource(source) && !isLocalCollaboration(source);
