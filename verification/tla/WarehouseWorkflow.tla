---- MODULE WarehouseWorkflow ----
EXTENDS Naturals

CONSTANT EnforceAtomicDispatchGuard

Operators == {"op1", "op2"}

CartStatuses == {"Free", "InUse", "Blocked", "Dispatched"}
BlockReasons == {"none", "maintenance", "damage"}
Stations == {"none", "PackB"}
FlowTags == {"Idle", "Prompting", "Running", "Succeeded", "Failed"}
Phases == {
  "None",
  "Unblocking",
  "BlockDialog",
  "Blocking",
  "PreflightRelease",
  "ReleaseDialog",
  "Releasing",
  "PreflightDispatch",
  "DispatchDialog",
  "DispatchStream",
  "SessionPrompt",
  "RefreshingSession"
}
RunningRpcPhases == {
  "Unblocking",
  "Blocking",
  "PreflightRelease",
  "Releasing",
  "PreflightDispatch",
  "DispatchStream"
}
RunningPhases == RunningRpcPhases \cup {"RefreshingSession"}
RetryablePhases == RunningRpcPhases \cup {"None"}
CacheViews == {"Synced", "OptimisticFree"}
TraceIds == {"none", "op1", "op2"}

VARIABLES
  \* Shared WarehouseStore Ref state
  cartStatus,
  cartBlockReason,
  cartStation,
  nextBatch,
  prevNextBatch,
  cartLastBatch,
  lastCommitPreStatus,
  stationUsed,
  \* Per-operator WarehouseConsole MVU + CommandFlow state
  flowTag,
  phase,
  streamStep,
  pausedPhase,
  lastFailedPhase,
  cacheView,
  originTrace,
  activeTrace,
  replayedUnderParent,
  justRestored,
  \* Monotonic per-operator exploration bounds for finite DAG + liveness
  started,
  retried,
  expiredOnce,
  restoredOnce

storeVars == <<
  cartStatus,
  cartBlockReason,
  cartStation,
  nextBatch,
  prevNextBatch,
  cartLastBatch,
  lastCommitPreStatus,
  stationUsed
>>

opVars == <<
  flowTag,
  phase,
  streamStep,
  pausedPhase,
  lastFailedPhase,
  cacheView,
  originTrace,
  activeTrace,
  replayedUnderParent,
  justRestored,
  started,
  retried,
  expiredOnce,
  restoredOnce
>>

vars == <<
  cartStatus,
  cartBlockReason,
  cartStation,
  nextBatch,
  prevNextBatch,
  cartLastBatch,
  lastCommitPreStatus,
  stationUsed,
  flowTag,
  phase,
  streamStep,
  pausedPhase,
  lastFailedPhase,
  cacheView,
  originTrace,
  activeTrace,
  replayedUnderParent,
  justRestored,
  started,
  retried,
  expiredOnce,
  restoredOnce
>>

Init ==
  /\ \/ /\ cartStatus = "Free"
        /\ cartBlockReason = "none"
     \/ /\ cartStatus = "Blocked"
        /\ cartBlockReason = "maintenance"
  /\ cartStation = "none"
  /\ nextBatch = 1
  /\ prevNextBatch = 1
  /\ cartLastBatch = 0
  /\ lastCommitPreStatus = "none"
  /\ stationUsed = FALSE
  /\ flowTag = [op \in Operators |-> "Idle"]
  /\ phase = [op \in Operators |-> "None"]
  /\ streamStep = [op \in Operators |-> 0]
  /\ pausedPhase = [op \in Operators |-> "None"]
  /\ lastFailedPhase = [op \in Operators |-> "None"]
  /\ cacheView = [op \in Operators |-> "Synced"]
  /\ originTrace = [op \in Operators |-> "none"]
  /\ activeTrace = [op \in Operators |-> "none"]
  /\ replayedUnderParent = [op \in Operators |-> FALSE]
  /\ justRestored = [op \in Operators |-> FALSE]
  /\ started = [op \in Operators |-> FALSE]
  /\ retried = [op \in Operators |-> FALSE]
  /\ expiredOnce = [op \in Operators |-> FALSE]
  /\ restoredOnce = [op \in Operators |-> FALSE]

TypeOK ==
  /\ cartStatus \in CartStatuses
  /\ cartBlockReason \in BlockReasons
  /\ cartStation \in Stations
  /\ nextBatch \in 1..5
  /\ prevNextBatch \in 1..5
  /\ cartLastBatch \in 0..4
  /\ lastCommitPreStatus \in (CartStatuses \cup {"none"})
  /\ stationUsed \in BOOLEAN
  /\ flowTag \in [Operators -> FlowTags]
  /\ phase \in [Operators -> Phases]
  /\ streamStep \in [Operators -> 0..4]
  /\ pausedPhase \in [Operators -> RetryablePhases]
  /\ lastFailedPhase \in [Operators -> RetryablePhases]
  /\ cacheView \in [Operators -> CacheViews]
  /\ originTrace \in [Operators -> TraceIds]
  /\ activeTrace \in [Operators -> TraceIds]
  /\ replayedUnderParent \in [Operators -> BOOLEAN]
  /\ justRestored \in [Operators -> BOOLEAN]
  /\ started \in [Operators -> BOOLEAN]
  /\ retried \in [Operators -> BOOLEAN]
  /\ expiredOnce \in [Operators -> BOOLEAN]
  /\ restoredOnce \in [Operators -> BOOLEAN]

(* -------------------------------------------------------------------------- *)
(* External Packstation Checkout / Release (models concurrent InUse races)    *)
(* -------------------------------------------------------------------------- *)

StationCheckout ==
  /\ ~stationUsed
  /\ cartStatus = "Free"
  /\ cartStatus' = "InUse"
  /\ cartStation' = "PackB"
  /\ cartBlockReason' = "none"
  /\ stationUsed' = TRUE
  /\ UNCHANGED <<nextBatch, prevNextBatch, cartLastBatch, lastCommitPreStatus, opVars>>

StationFinish ==
  /\ cartStatus = "InUse"
  /\ cartStatus' = "Free"
  /\ cartStation' = "none"
  /\ cartBlockReason' = "none"
  /\ UNCHANGED <<nextBatch, prevNextBatch, cartLastBatch, lastCommitPreStatus, stationUsed, opVars>>

(* -------------------------------------------------------------------------- *)
(* Operator Workflow Entry Actions (WarehouseConsole MVU)                     *)
(* -------------------------------------------------------------------------- *)

StartUnblock(op) ==
  /\ ~started[op]
  /\ phase[op] = "None"
  /\ cartStatus = "Blocked"
  /\ started' = [started EXCEPT ![op] = TRUE]
  /\ justRestored' = [justRestored EXCEPT ![op] = FALSE]
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "None"]
  /\ flowTag' = [flowTag EXCEPT ![op] = "Running"]
  /\ phase' = [phase EXCEPT ![op] = "Unblocking"]
  /\ cacheView' = [cacheView EXCEPT ![op] = "OptimisticFree"]
  /\ originTrace' = [originTrace EXCEPT ![op] = op]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = op]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<storeVars, streamStep, pausedPhase, retried, expiredOnce, restoredOnce>>

OpenBlockDialog(op) ==
  /\ ~started[op]
  /\ phase[op] = "None"
  /\ cartStatus # "Blocked"
  /\ started' = [started EXCEPT ![op] = TRUE]
  /\ justRestored' = [justRestored EXCEPT ![op] = FALSE]
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "None"]
  /\ flowTag' = [flowTag EXCEPT ![op] = "Prompting"]
  /\ phase' = [phase EXCEPT ![op] = "BlockDialog"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<storeVars, streamStep, pausedPhase, cacheView, retried, expiredOnce, restoredOnce>>

StartPreflightRelease(op) ==
  /\ ~started[op]
  /\ phase[op] = "None"
  /\ cartStatus # "Blocked"
  /\ started' = [started EXCEPT ![op] = TRUE]
  /\ justRestored' = [justRestored EXCEPT ![op] = FALSE]
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "None"]
  /\ flowTag' = [flowTag EXCEPT ![op] = "Running"]
  /\ phase' = [phase EXCEPT ![op] = "PreflightRelease"]
  /\ originTrace' = [originTrace EXCEPT ![op] = op]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = op]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<storeVars, streamStep, pausedPhase, cacheView, retried, expiredOnce, restoredOnce>>

StartPreflightDispatch(op) ==
  /\ ~started[op]
  /\ phase[op] = "None"
  /\ cartStatus \in {"Free", "Dispatched"}
  /\ started' = [started EXCEPT ![op] = TRUE]
  /\ justRestored' = [justRestored EXCEPT ![op] = FALSE]
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "None"]
  /\ flowTag' = [flowTag EXCEPT ![op] = "Running"]
  /\ phase' = [phase EXCEPT ![op] = "PreflightDispatch"]
  /\ originTrace' = [originTrace EXCEPT ![op] = op]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = op]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<storeVars, streamStep, pausedPhase, cacheView, retried, expiredOnce, restoredOnce>>

(* -------------------------------------------------------------------------- *)
(* UnblockCart (Optimistic Cache Patch + Rollback on Conflict / InUse)        *)
(* -------------------------------------------------------------------------- *)

ResolveUnblockOk(op) ==
  /\ phase[op] = "Unblocking"
  /\ cartStatus # "InUse"
  /\ cartStatus' = "Free"
  /\ cartStation' = "none"
  /\ cartBlockReason' = "none"
  /\ flowTag' = [flowTag EXCEPT ![op] = "Succeeded"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ cacheView' = [cacheView EXCEPT ![op] = "Synced"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      nextBatch, prevNextBatch, cartLastBatch, lastCommitPreStatus, stationUsed,
      streamStep, pausedPhase, lastFailedPhase, justRestored, started, retried, expiredOnce, restoredOnce
    >>

ResolveUnblockConflict(op) ==
  /\ phase[op] = "Unblocking"
  /\ flowTag' = [flowTag EXCEPT ![op] = "Failed"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "Unblocking"]
  /\ cacheView' = [cacheView EXCEPT ![op] = "Synced"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, justRestored, started, retried, expiredOnce, restoredOnce
    >>

(* -------------------------------------------------------------------------- *)
(* BlockCart (Dialog Gate + Atomic Store Block)                               *)
(* -------------------------------------------------------------------------- *)

SubmitBlock(op) ==
  /\ phase[op] = "BlockDialog"
  /\ flowTag' = [flowTag EXCEPT ![op] = "Running"]
  /\ phase' = [phase EXCEPT ![op] = "Blocking"]
  /\ originTrace' = [originTrace EXCEPT ![op] = op]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = op]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, lastFailedPhase, cacheView, justRestored, started, retried, expiredOnce, restoredOnce
    >>

CancelBlockDialog(op) ==
  /\ phase[op] = "BlockDialog"
  /\ flowTag' = [flowTag EXCEPT ![op] = IF lastFailedPhase[op] # "None" THEN "Failed" ELSE "Idle"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, lastFailedPhase, cacheView, justRestored, started, retried, expiredOnce, restoredOnce
    >>

ResolveBlockOk(op) ==
  /\ phase[op] = "Blocking"
  /\ cartStatus' = "Blocked"
  /\ cartStation' = "none"
  /\ cartBlockReason' = "damage"
  /\ flowTag' = [flowTag EXCEPT ![op] = "Succeeded"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      nextBatch, prevNextBatch, cartLastBatch, lastCommitPreStatus, stationUsed,
      streamStep, pausedPhase, lastFailedPhase, cacheView, justRestored, started, retried, expiredOnce, restoredOnce
    >>

(* -------------------------------------------------------------------------- *)
(* ReleaseCart (Preflight -> AlertDialog -> Atomic Release)                   *)
(* -------------------------------------------------------------------------- *)

ResolvePreflightReleaseOk(op) ==
  /\ phase[op] = "PreflightRelease"
  /\ cartStatus \notin {"InUse", "Blocked"}
  /\ flowTag' = [flowTag EXCEPT ![op] = "Prompting"]
  /\ phase' = [phase EXCEPT ![op] = "ReleaseDialog"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, lastFailedPhase, cacheView, originTrace, justRestored,
      started, retried, expiredOnce, restoredOnce
    >>

ResolvePreflightReleaseFail(op) ==
  /\ phase[op] = "PreflightRelease"
  /\ cartStatus \in {"InUse", "Blocked"}
  /\ flowTag' = [flowTag EXCEPT ![op] = "Failed"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "PreflightRelease"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, cacheView, justRestored, started, retried, expiredOnce, restoredOnce
    >>

ConfirmRelease(op) ==
  /\ phase[op] = "ReleaseDialog"
  /\ flowTag' = [flowTag EXCEPT ![op] = "Running"]
  /\ phase' = [phase EXCEPT ![op] = "Releasing"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = originTrace[op]]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = TRUE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, lastFailedPhase, cacheView, originTrace, justRestored,
      started, retried, expiredOnce, restoredOnce
    >>

CloseReleaseDialog(op) ==
  /\ phase[op] = "ReleaseDialog"
  /\ flowTag' = [flowTag EXCEPT ![op] = IF lastFailedPhase[op] # "None" THEN "Failed" ELSE "Idle"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, lastFailedPhase, cacheView, justRestored,
      started, retried, expiredOnce, restoredOnce
    >>

ResolveReleaseOk(op) ==
  /\ phase[op] = "Releasing"
  /\ cartStatus \notin {"InUse", "Blocked"}
  /\ lastCommitPreStatus' = cartStatus
  /\ cartStatus' = "Free"
  /\ cartStation' = "none"
  /\ cartBlockReason' = "none"
  /\ flowTag' = [flowTag EXCEPT ![op] = "Succeeded"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      nextBatch, prevNextBatch, cartLastBatch, stationUsed,
      streamStep, pausedPhase, lastFailedPhase, cacheView, justRestored, started, retried, expiredOnce, restoredOnce
    >>

ResolveReleaseFail(op) ==
  /\ phase[op] = "Releasing"
  /\ cartStatus \in {"InUse", "Blocked"}
  /\ flowTag' = [flowTag EXCEPT ![op] = "Failed"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "Releasing"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, cacheView, justRestored, started, retried, expiredOnce, restoredOnce
    >>

(* -------------------------------------------------------------------------- *)
(* DispatchCartBatch (Preflight -> Dialog -> 4-Step Stream + Cancel)          *)
(* -------------------------------------------------------------------------- *)

ResolvePreflightDispatchOk(op) ==
  /\ phase[op] = "PreflightDispatch"
  /\ cartStatus \notin {"InUse", "Blocked"}
  /\ flowTag' = [flowTag EXCEPT ![op] = "Prompting"]
  /\ phase' = [phase EXCEPT ![op] = "DispatchDialog"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, lastFailedPhase, cacheView, originTrace, justRestored,
      started, retried, expiredOnce, restoredOnce
    >>

ResolvePreflightDispatchFail(op) ==
  /\ phase[op] = "PreflightDispatch"
  /\ cartStatus \in {"InUse", "Blocked"}
  /\ flowTag' = [flowTag EXCEPT ![op] = "Failed"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "PreflightDispatch"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, cacheView, justRestored, started, retried, expiredOnce, restoredOnce
    >>

ConfirmDispatch(op) ==
  /\ phase[op] = "DispatchDialog"
  /\ flowTag' = [flowTag EXCEPT ![op] = "Running"]
  /\ phase' = [phase EXCEPT ![op] = "DispatchStream"]
  /\ streamStep' = [streamStep EXCEPT ![op] = 1]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = originTrace[op]]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = TRUE]
  /\ UNCHANGED <<
      storeVars, pausedPhase, lastFailedPhase, cacheView, originTrace, justRestored,
      started, retried, expiredOnce, restoredOnce
    >>

CloseDispatchDialog(op) ==
  /\ phase[op] = "DispatchDialog"
  /\ flowTag' = [flowTag EXCEPT ![op] = "Idle"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, lastFailedPhase, cacheView, justRestored,
      started, retried, expiredOnce, restoredOnce
    >>

CancelDispatch(op) ==
  /\ phase[op] = "DispatchStream"
  /\ flowTag' = [flowTag EXCEPT ![op] = "Succeeded"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ streamStep' = [streamStep EXCEPT ![op] = 0]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, pausedPhase, lastFailedPhase, cacheView, justRestored,
      started, retried, expiredOnce, restoredOnce
    >>

DispatchStep(op) ==
  /\ phase[op] = "DispatchStream"
  /\ IF EnforceAtomicDispatchGuard /\ cartStatus \in {"InUse", "Blocked"}
     THEN /\ flowTag' = [flowTag EXCEPT ![op] = "Failed"]
          /\ phase' = [phase EXCEPT ![op] = "None"]
          /\ streamStep' = [streamStep EXCEPT ![op] = 0]
          /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "DispatchStream"]
          /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
          /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
          /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
          /\ UNCHANGED <<
              storeVars, pausedPhase, cacheView, justRestored, started, retried, expiredOnce, restoredOnce
            >>
     ELSE IF streamStep[op] < 4
          THEN /\ streamStep' = [streamStep EXCEPT ![op] = @ + 1]
               /\ UNCHANGED <<
                   storeVars, flowTag, phase, pausedPhase, lastFailedPhase, cacheView,
                   originTrace, activeTrace, replayedUnderParent, justRestored,
                   started, retried, expiredOnce, restoredOnce
                 >>
          ELSE /\ lastCommitPreStatus' = cartStatus
               /\ prevNextBatch' = nextBatch
               /\ cartLastBatch' = nextBatch
               /\ nextBatch' = nextBatch + 1
               /\ cartStatus' = "Dispatched"
               /\ cartStation' = IF EnforceAtomicDispatchGuard THEN "none" ELSE cartStation
               /\ cartBlockReason' = IF EnforceAtomicDispatchGuard THEN "none" ELSE cartBlockReason
               /\ flowTag' = [flowTag EXCEPT ![op] = "Succeeded"]
               /\ phase' = [phase EXCEPT ![op] = "None"]
               /\ streamStep' = [streamStep EXCEPT ![op] = 0]
               /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
               /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
               /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
               /\ UNCHANGED <<
                   stationUsed, pausedPhase, lastFailedPhase, cacheView, justRestored,
                   started, retried, expiredOnce, restoredOnce
                 >>

(* -------------------------------------------------------------------------- *)
(* SessionExpired -> RefreshSession -> Replay (Unified TraceId via ParentSpan)*)
(* -------------------------------------------------------------------------- *)

ExpireSession(op) ==
  /\ ~expiredOnce[op]
  /\ phase[op] \in RunningRpcPhases
  /\ expiredOnce' = [expiredOnce EXCEPT ![op] = TRUE]
  /\ pausedPhase' = [pausedPhase EXCEPT ![op] = phase[op]]
  /\ phase' = [phase EXCEPT ![op] = "SessionPrompt"]
  /\ flowTag' = [flowTag EXCEPT ![op] = "Prompting"]
  /\ streamStep' = [streamStep EXCEPT ![op] = 0]
  /\ cacheView' = [cacheView EXCEPT ![op] = "Synced"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, lastFailedPhase, originTrace, justRestored, started, retried, restoredOnce
    >>

ConfirmSessionRefresh(op) ==
  /\ phase[op] = "SessionPrompt"
  /\ phase' = [phase EXCEPT ![op] = "RefreshingSession"]
  /\ flowTag' = [flowTag EXCEPT ![op] = "Running"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = originTrace[op]]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = TRUE]
  /\ UNCHANGED <<
      storeVars, streamStep, pausedPhase, lastFailedPhase, cacheView, originTrace,
      justRestored, started, retried, expiredOnce, restoredOnce
    >>

DeclineSessionRefresh(op) ==
  /\ phase[op] = "SessionPrompt"
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = pausedPhase[op]]
  /\ pausedPhase' = [pausedPhase EXCEPT ![op] = "None"]
  /\ phase' = [
       phase EXCEPT ![op] =
         IF pausedPhase[op] = "Blocking" THEN "BlockDialog"
         ELSE IF pausedPhase[op] = "Releasing" THEN "ReleaseDialog"
         ELSE "None"
     ]
  /\ flowTag' = [
       flowTag EXCEPT ![op] =
         IF pausedPhase[op] \in {"Blocking", "Releasing"} THEN "Prompting"
         ELSE "Failed"
     ]
  /\ originTrace' = [
       originTrace EXCEPT ![op] =
         IF pausedPhase[op] = "Releasing" THEN originTrace[op]
         ELSE "none"
     ]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<
      storeVars, streamStep, cacheView, justRestored, started, retried, expiredOnce, restoredOnce
    >>

ResolveSessionRefresh(op) ==
  /\ phase[op] = "RefreshingSession"
  /\ phase' = [phase EXCEPT ![op] = pausedPhase[op]]
  /\ pausedPhase' = [pausedPhase EXCEPT ![op] = "None"]
  /\ flowTag' = [flowTag EXCEPT ![op] = "Running"]
  /\ streamStep' = [streamStep EXCEPT ![op] = IF pausedPhase[op] = "DispatchStream" THEN 1 ELSE 0]
  /\ cacheView' = [cacheView EXCEPT ![op] = IF pausedPhase[op] = "Unblocking" THEN "OptimisticFree" ELSE "Synced"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = originTrace[op]]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = TRUE]
  /\ UNCHANGED <<
      storeVars, lastFailedPhase, originTrace, justRestored, started, retried, expiredOnce, restoredOnce
    >>

(* -------------------------------------------------------------------------- *)
(* Error Banner Retry & Browser History Restore                               *)
(* -------------------------------------------------------------------------- *)

RetryFailedAction(op) ==
  /\ ~retried[op]
  /\ flowTag[op] = "Failed"
  /\ lastFailedPhase[op] # "None"
  /\ retried' = [retried EXCEPT ![op] = TRUE]
  /\ justRestored' = [justRestored EXCEPT ![op] = FALSE]
  /\ phase' = [phase EXCEPT ![op] = lastFailedPhase[op]]
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "None"]
  /\ flowTag' = [flowTag EXCEPT ![op] = "Running"]
  /\ streamStep' = [streamStep EXCEPT ![op] = IF lastFailedPhase[op] = "DispatchStream" THEN 1 ELSE 0]
  /\ cacheView' = [cacheView EXCEPT ![op] = IF lastFailedPhase[op] = "Unblocking" THEN "OptimisticFree" ELSE "Synced"]
  /\ originTrace' = [originTrace EXCEPT ![op] = op]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = op]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<storeVars, pausedPhase, started, expiredOnce, restoredOnce>>

HistoryRestore(op) ==
  /\ ~restoredOnce[op]
  /\ phase[op] # "None"
  /\ restoredOnce' = [restoredOnce EXCEPT ![op] = TRUE]
  /\ justRestored' = [justRestored EXCEPT ![op] = TRUE]
  /\ flowTag' = [flowTag EXCEPT ![op] = "Idle"]
  /\ phase' = [phase EXCEPT ![op] = "None"]
  /\ streamStep' = [streamStep EXCEPT ![op] = 0]
  /\ pausedPhase' = [pausedPhase EXCEPT ![op] = "None"]
  /\ lastFailedPhase' = [lastFailedPhase EXCEPT ![op] = "None"]
  /\ cacheView' = [cacheView EXCEPT ![op] = "Synced"]
  /\ originTrace' = [originTrace EXCEPT ![op] = "none"]
  /\ activeTrace' = [activeTrace EXCEPT ![op] = "none"]
  /\ replayedUnderParent' = [replayedUnderParent EXCEPT ![op] = FALSE]
  /\ UNCHANGED <<storeVars, started, retried, expiredOnce>>

Quiescent ==
  /\ \A op \in Operators : phase[op] = "None"
  /\ cartStatus # "InUse"
  /\ UNCHANGED vars

OperatorStep(op) ==
  \/ StartUnblock(op)
  \/ OpenBlockDialog(op)
  \/ StartPreflightRelease(op)
  \/ StartPreflightDispatch(op)
  \/ ResolveUnblockOk(op)
  \/ ResolveUnblockConflict(op)
  \/ SubmitBlock(op)
  \/ CancelBlockDialog(op)
  \/ ResolveBlockOk(op)
  \/ ResolvePreflightReleaseOk(op)
  \/ ResolvePreflightReleaseFail(op)
  \/ ConfirmRelease(op)
  \/ CloseReleaseDialog(op)
  \/ ResolveReleaseOk(op)
  \/ ResolveReleaseFail(op)
  \/ ResolvePreflightDispatchOk(op)
  \/ ResolvePreflightDispatchFail(op)
  \/ ConfirmDispatch(op)
  \/ CloseDispatchDialog(op)
  \/ CancelDispatch(op)
  \/ DispatchStep(op)
  \/ ExpireSession(op)
  \/ ConfirmSessionRefresh(op)
  \/ DeclineSessionRefresh(op)
  \/ ResolveSessionRefresh(op)
  \/ RetryFailedAction(op)
  \/ HistoryRestore(op)

Next ==
  \/ StationCheckout
  \/ StationFinish
  \/ \E op \in Operators : OperatorStep(op)
  \/ Quiescent

FairStep ==
  \/ StationFinish
  \/ \E op \in Operators :
       \/ ResolveUnblockOk(op)
       \/ ResolveUnblockConflict(op)
       \/ SubmitBlock(op)
       \/ CancelBlockDialog(op)
       \/ ResolveBlockOk(op)
       \/ ResolvePreflightReleaseOk(op)
       \/ ResolvePreflightReleaseFail(op)
       \/ ConfirmRelease(op)
       \/ CloseReleaseDialog(op)
       \/ ResolveReleaseOk(op)
       \/ ResolveReleaseFail(op)
       \/ ResolvePreflightDispatchOk(op)
       \/ ResolvePreflightDispatchFail(op)
       \/ ConfirmDispatch(op)
       \/ CloseDispatchDialog(op)
       \/ CancelDispatch(op)
       \/ DispatchStep(op)
       \/ ConfirmSessionRefresh(op)
       \/ DeclineSessionRefresh(op)
       \/ ResolveSessionRefresh(op)

Spec == Init /\ [][Next]_vars /\ WF_vars(FairStep)

(* -------------------------------------------------------------------------- *)
(* Safety Invariants                                                          *)
(* -------------------------------------------------------------------------- *)

CartRepresentationInv ==
  /\ (cartStatus = "Blocked") <=> (cartBlockReason # "none")
  /\ (cartStatus = "InUse") <=> (cartStation # "none")

NoDispatchedWhileBlockedOrInUse ==
  /\ lastCommitPreStatus \notin {"Blocked", "InUse"}
  /\ (cartStatus = "Dispatched") => (cartBlockReason = "none" /\ cartStation = "none")

BatchMonotonicity ==
  /\ nextBatch >= prevNextBatch
  /\ (cartLastBatch = 0 /\ nextBatch = 1) \/ (cartLastBatch > 0 /\ nextBatch = cartLastBatch + 1)

NoRunningAfterRestore ==
  \A op \in Operators :
    /\ justRestored[op] => (flowTag[op] # "Running" /\ phase[op] = "None" /\ cacheView[op] = "Synced")
    /\ (flowTag[op] = "Running") <=> (phase[op] \in RunningPhases)

OptimisticCacheConverges ==
  \A op \in Operators :
    (cacheView[op] = "OptimisticFree") => (phase[op] = "Unblocking" /\ flowTag[op] = "Running")

UnifiedTraceParenting ==
  \A op \in Operators :
    /\ (phase[op] \in {"ReleaseDialog", "DispatchDialog", "SessionPrompt"}) =>
         (originTrace[op] = op /\ activeTrace[op] = "none")
    /\ (phase[op] \in RunningPhases) =>
         (originTrace[op] = op /\ activeTrace[op] = originTrace[op])
    /\ replayedUnderParent[op] =>
         (phase[op] \in RunningPhases /\ activeTrace[op] = originTrace[op] /\ originTrace[op] = op)
    /\ (phase[op] = "None") =>
         (originTrace[op] = "none" /\ activeTrace[op] = "none" /\ ~replayedUnderParent[op])

(* -------------------------------------------------------------------------- *)
(* Temporal Liveness Property                                                 *)
(* -------------------------------------------------------------------------- *)

EventualCommandConvergence ==
  <>[](\A op \in Operators :
         /\ flowTag[op] \in {"Idle", "Succeeded", "Failed"}
         /\ phase[op] = "None"
         /\ cacheView[op] = "Synced")
====
