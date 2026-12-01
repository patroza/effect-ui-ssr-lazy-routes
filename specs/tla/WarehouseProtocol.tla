--------------------------- MODULE WarehouseProtocol ---------------------------
(*
 * Formal TLA+ specification of the Warehouse client-server protocol
 * modeled from:
 *   - src/server/services/WarehouseStore.ts
 *   - src/warehouse/WarehouseState.ts
 *   - src/workflow/CommandFlow.ts
 *
 * Parameterized by CONSTANT StrictGuards (BOOLEAN):
 *   - StrictGuards = FALSE models the current origin/main implementation,
 *     where releaseCart can clear a Blocked cart without clearing blockReason,
 *     dispatchCartStep commits without re-checking Blocked/InUse status
 *     (TOCTOU race), and modals can overlap (e.g. sessionPrompt over blockDialog).
 *   - StrictGuards = TRUE models the hardened protocol with server-side status
 *     guards, exclusive client modals, and restore-safe workflow resets.
 *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANT StrictGuards

Carts == {"c1", "c2"}
Statuses == {"Free", "InUse", "Blocked", "Dispatched"}
BlockReasons == {"None", "Damage", "Maintenance"}
FlowStates == {"Idle", "Running", "Succeeded", "Failed"}
DispatchSteps == {"None", "validate", "reserve", "print", "erp"}
MaxBatch == 3

OptionalCart == Carts \cup {"None"}

VARIABLES
  status,                 \* [Carts -> Statuses]
  blockReason,            \* [Carts -> BlockReasons]
  lastBatch,              \* [Carts -> 0..MaxBatch]
  nextBatch,              \* 1..MaxBatch
  blockDialog,            \* OptionalCart
  releaseAlert,           \* OptionalCart
  dispatchModal,          \* OptionalCart
  sessionPrompt,          \* OptionalCart
  flow,                   \* FlowStates
  preflightDispatch,      \* OptionalCart (in-flight preflightDispatchCart RPC)
  dispatchCart,           \* OptionalCart (cart currently executing DispatchCartBatch)
  dispatchStep,           \* DispatchSteps
  sessionExpired,         \* BOOLEAN (simulated session expiry toggle)
  restored,               \* BOOLEAN (TRUE immediately after HistoryRestore)
  dispatchedBlockedCart   \* BOOLEAN (safety ghost variable: TRUE if a Blocked cart was dispatched)

vars == <<
  status, blockReason, lastBatch, nextBatch,
  blockDialog, releaseAlert, dispatchModal, sessionPrompt,
  flow, preflightDispatch, dispatchCart, dispatchStep,
  sessionExpired, restored, dispatchedBlockedCart
>>

OpenModalCount ==
  (IF blockDialog # "None" THEN 1 ELSE 0) +
  (IF releaseAlert # "None" THEN 1 ELSE 0) +
  (IF dispatchModal # "None" THEN 1 ELSE 0) +
  (IF sessionPrompt # "None" THEN 1 ELSE 0)

NoModalOpen == OpenModalCount = 0

TypeOK ==
  /\ StrictGuards \in BOOLEAN
  /\ status \in [Carts -> Statuses]
  /\ blockReason \in [Carts -> BlockReasons]
  /\ lastBatch \in [Carts -> 0..MaxBatch]
  /\ nextBatch \in 1..MaxBatch
  /\ blockDialog \in OptionalCart
  /\ releaseAlert \in OptionalCart
  /\ dispatchModal \in OptionalCart
  /\ sessionPrompt \in OptionalCart
  /\ flow \in FlowStates
  /\ preflightDispatch \in OptionalCart
  /\ dispatchCart \in OptionalCart
  /\ dispatchStep \in DispatchSteps
  /\ sessionExpired \in BOOLEAN
  /\ restored \in BOOLEAN
  /\ dispatchedBlockedCart \in BOOLEAN

Init ==
  /\ status = [c \in Carts |-> IF c = "c1" THEN "Free" ELSE "Blocked"]
  /\ blockReason = [c \in Carts |-> IF c = "c1" THEN "None" ELSE "Maintenance"]
  /\ lastBatch = [c \in Carts |-> 0]
  /\ nextBatch = 1
  /\ blockDialog = "None"
  /\ releaseAlert = "None"
  /\ dispatchModal = "None"
  /\ sessionPrompt = "None"
  /\ flow = "Idle"
  /\ preflightDispatch = "None"
  /\ dispatchCart = "None"
  /\ dispatchStep = "None"
  /\ sessionExpired = FALSE
  /\ restored = FALSE
  /\ dispatchedBlockedCart = FALSE

\* ---------------------------------------------------------------------------
\* Environment / Operator Controls
\* ---------------------------------------------------------------------------

ToggleSessionExpired ==
  /\ sessionExpired' = ~sessionExpired
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       blockDialog, releaseAlert, dispatchModal, sessionPrompt,
       flow, preflightDispatch, dispatchCart, dispatchStep,
       dispatchedBlockedCart
     >>

\* Models another station checking out or returning a Free/InUse cart on the server.
ServerToggleInUse(c) ==
  /\ status[c] \in {"Free", "InUse"}
  /\ status' = [status EXCEPT ![c] = IF @ = "Free" THEN "InUse" ELSE "Free"]
  /\ restored' = FALSE
  /\ UNCHANGED <<
       blockReason, lastBatch, nextBatch,
       blockDialog, releaseAlert, dispatchModal, sessionPrompt,
       flow, preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

\* Models a concurrent operator (or second tab) blocking a cart directly on the server.
ServerBlockCart(c, reason) ==
  /\ reason \in {"Damage", "Maintenance"}
  /\ status[c] # "Blocked"
  /\ status' = [status EXCEPT ![c] = "Blocked"]
  /\ blockReason' = [blockReason EXCEPT ![c] = reason]
  /\ restored' = FALSE
  /\ UNCHANGED <<
       lastBatch, nextBatch,
       blockDialog, releaseAlert, dispatchModal, sessionPrompt,
       flow, preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

\* ---------------------------------------------------------------------------
\* Unblock Cart (WarehouseStore.unblockCart + WarehouseState.ClickedUnblock)
\* ---------------------------------------------------------------------------

UnblockCart(c) ==
  /\ flow # "Running"
  /\ (~StrictGuards \/ (NoModalOpen /\ status[c] = "Blocked"))
  /\ IF sessionExpired THEN
       /\ sessionPrompt' = c
       /\ flow' = "Idle"
       /\ IF StrictGuards THEN
            /\ blockDialog' = "None"
            /\ releaseAlert' = "None"
            /\ dispatchModal' = "None"
          ELSE
            UNCHANGED <<blockDialog, releaseAlert, dispatchModal>>
       /\ UNCHANGED <<status, blockReason>>
     ELSE
       /\ status' = [status EXCEPT ![c] = "Free"]
       /\ blockReason' = [blockReason EXCEPT ![c] = "None"]
       /\ flow' = "Succeeded"
       /\ UNCHANGED <<blockDialog, releaseAlert, dispatchModal, sessionPrompt>>
  /\ restored' = FALSE
  /\ UNCHANGED <<
       lastBatch, nextBatch,
       preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

\* ---------------------------------------------------------------------------
\* Block Cart Dialog (WarehouseState.ClickedOpenBlockDialog / SubmittedBlockForm)
\* ---------------------------------------------------------------------------

OpenBlockDialog(c) ==
  /\ flow # "Running"
  /\ (~StrictGuards \/ NoModalOpen)
  /\ blockDialog' = c
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       releaseAlert, dispatchModal, sessionPrompt,
       flow, preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

CloseBlockDialog ==
  /\ blockDialog # "None"
  /\ blockDialog' = "None"
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       releaseAlert, dispatchModal, sessionPrompt,
       flow, preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

SubmitBlockDialog(reason) ==
  /\ blockDialog # "None"
  /\ reason \in {"Damage", "Maintenance"}
  /\ flow # "Running"
  /\ LET c == blockDialog IN
     IF sessionExpired THEN
       \* On origin/main (StrictGuards = FALSE), FailedAction(SessionExpiredError)
       \* opens sessionPrompt while leaving blockDialog open!
       /\ sessionPrompt' = c
       /\ blockDialog' = IF StrictGuards THEN "None" ELSE blockDialog
       /\ flow' = "Idle"
       /\ UNCHANGED <<status, blockReason>>
     ELSE
       /\ status' = [status EXCEPT ![c] = "Blocked"]
       /\ blockReason' = [blockReason EXCEPT ![c] = reason]
       /\ blockDialog' = "None"
       /\ flow' = "Succeeded"
       /\ UNCHANGED sessionPrompt
  /\ restored' = FALSE
  /\ UNCHANGED <<
       lastBatch, nextBatch,
       releaseAlert, dispatchModal,
       preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

\* ---------------------------------------------------------------------------
\* Release Cart Flow (WarehouseStore.preflightReleaseCart / releaseCart)
\* ---------------------------------------------------------------------------

OpenReleaseAlert(c) ==
  /\ flow # "Running"
  /\ (~StrictGuards \/ (NoModalOpen /\ status[c] # "Blocked"))
  /\ IF sessionExpired THEN
       /\ sessionPrompt' = c
       /\ flow' = "Idle"
       /\ IF StrictGuards THEN
            /\ blockDialog' = "None"
            /\ releaseAlert' = "None"
            /\ dispatchModal' = "None"
          ELSE
            UNCHANGED <<blockDialog, releaseAlert, dispatchModal>>
     ELSE IF status[c] = "InUse" THEN
       /\ flow' = "Failed"
       /\ UNCHANGED <<blockDialog, releaseAlert, dispatchModal, sessionPrompt>>
     ELSE
       /\ releaseAlert' = c
       /\ flow' = "Idle"
       /\ UNCHANGED <<blockDialog, dispatchModal, sessionPrompt>>
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

CloseReleaseAlert ==
  /\ releaseAlert # "None"
  /\ releaseAlert' = "None"
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       blockDialog, dispatchModal, sessionPrompt,
       flow, preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

ConfirmReleaseCart ==
  /\ releaseAlert # "None"
  /\ flow # "Running"
  /\ LET c == releaseAlert IN
     IF sessionExpired THEN
       /\ sessionPrompt' = c
       /\ releaseAlert' = IF StrictGuards THEN "None" ELSE releaseAlert
       /\ flow' = "Idle"
       /\ UNCHANGED <<status, blockReason>>
     ELSE IF status[c] = "InUse" \/ (StrictGuards /\ status[c] = "Blocked") THEN
       /\ releaseAlert' = "None"
       /\ flow' = "Failed"
       /\ UNCHANGED <<status, blockReason, sessionPrompt>>
     ELSE
       \* On origin/main (StrictGuards = FALSE), releaseCart sets status = "Free"
       \* without checking status = "Blocked" and without clearing blockReason!
       /\ status' = [status EXCEPT ![c] = "Free"]
       /\ blockReason' = IF StrictGuards
                           THEN [blockReason EXCEPT ![c] = "None"]
                           ELSE blockReason
       /\ releaseAlert' = "None"
       /\ flow' = "Succeeded"
       /\ UNCHANGED sessionPrompt
  /\ restored' = FALSE
  /\ UNCHANGED <<
       lastBatch, nextBatch,
       blockDialog, dispatchModal,
       preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

\* ---------------------------------------------------------------------------
\* Dispatch Cart Multi-Step Flow (Preflight -> Modal -> 4-step Stream)
\* ---------------------------------------------------------------------------

StartPreflightDispatch(c) ==
  /\ nextBatch < MaxBatch
  /\ preflightDispatch = "None"
  /\ dispatchCart = "None"
  /\ flow # "Running"
  /\ (~StrictGuards \/ NoModalOpen)
  /\ preflightDispatch' = c
  /\ flow' = "Idle"
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       blockDialog, releaseAlert, dispatchModal, sessionPrompt,
       dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

CompletePreflightDispatch ==
  /\ preflightDispatch # "None"
  /\ LET c == preflightDispatch IN
     IF sessionExpired THEN
       /\ preflightDispatch' = "None"
       /\ sessionPrompt' = c
       /\ flow' = "Idle"
       /\ IF StrictGuards THEN
            /\ blockDialog' = "None"
            /\ releaseAlert' = "None"
            /\ dispatchModal' = "None"
          ELSE
            UNCHANGED <<blockDialog, releaseAlert, dispatchModal>>
     ELSE IF status[c] \in {"InUse", "Blocked"} THEN
       /\ preflightDispatch' = "None"
       /\ flow' = "Failed"
       /\ UNCHANGED <<blockDialog, releaseAlert, dispatchModal, sessionPrompt>>
     ELSE
       /\ preflightDispatch' = "None"
       /\ dispatchModal' = c
       /\ IF StrictGuards THEN
            /\ blockDialog' = "None"
            /\ releaseAlert' = "None"
            /\ sessionPrompt' = "None"
          ELSE
            UNCHANGED <<blockDialog, releaseAlert, sessionPrompt>>
       /\ UNCHANGED flow
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

CloseDispatchModal ==
  /\ dispatchModal # "None"
  /\ dispatchModal' = "None"
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       blockDialog, releaseAlert, sessionPrompt,
       flow, preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

ConfirmDispatchModal ==
  /\ dispatchModal # "None"
  /\ nextBatch < MaxBatch
  /\ dispatchCart = "None"
  /\ flow # "Running"
  /\ LET c == dispatchModal IN
     /\ dispatchModal' = "None"
     /\ dispatchCart' = c
     /\ dispatchStep' = "validate"
     /\ flow' = "Running"
     /\ restored' = FALSE
     /\ UNCHANGED <<
          status, blockReason, lastBatch, nextBatch,
          blockDialog, releaseAlert, sessionPrompt,
          preflightDispatch, sessionExpired, dispatchedBlockedCart
        >>

AdvanceDispatchStep ==
  /\ flow = "Running"
  /\ dispatchCart # "None"
  /\ dispatchStep \in {"validate", "reserve", "print", "erp"}
  /\ LET c == dispatchCart IN
     IF sessionExpired THEN
       /\ dispatchCart' = "None"
       /\ dispatchStep' = "None"
       /\ flow' = "Idle"
       /\ sessionPrompt' = c
       /\ IF StrictGuards THEN
            /\ blockDialog' = "None"
            /\ releaseAlert' = "None"
            /\ dispatchModal' = "None"
          ELSE
            UNCHANGED <<blockDialog, releaseAlert, dispatchModal>>
       /\ UNCHANGED <<status, blockReason, lastBatch, nextBatch, dispatchedBlockedCart>>
     ELSE IF StrictGuards /\ status[c] \in {"Blocked", "InUse"} THEN
       \* Hardened server guard: reject mid-stream if cart became Blocked or InUse.
       /\ dispatchCart' = "None"
       /\ dispatchStep' = "None"
       /\ flow' = "Failed"
       /\ UNCHANGED <<
            status, blockReason, lastBatch, nextBatch,
            blockDialog, releaseAlert, dispatchModal, sessionPrompt,
            dispatchedBlockedCart
          >>
     ELSE IF dispatchStep = "validate" THEN
       /\ dispatchStep' = "reserve"
       /\ UNCHANGED <<
            status, blockReason, lastBatch, nextBatch,
            blockDialog, releaseAlert, dispatchModal, sessionPrompt,
            flow, dispatchCart, dispatchedBlockedCart
          >>
     ELSE IF dispatchStep = "reserve" THEN
       /\ dispatchStep' = "print"
       /\ UNCHANGED <<
            status, blockReason, lastBatch, nextBatch,
            blockDialog, releaseAlert, dispatchModal, sessionPrompt,
            flow, dispatchCart, dispatchedBlockedCart
          >>
     ELSE IF dispatchStep = "print" THEN
       /\ dispatchStep' = "erp"
       /\ UNCHANGED <<
            status, blockReason, lastBatch, nextBatch,
            blockDialog, releaseAlert, dispatchModal, sessionPrompt,
            flow, dispatchCart, dispatchedBlockedCart
          >>
     ELSE
       \* Final step ("erp"): commit dispatch and allocate monotonic batch ID.
       \* On origin/main (StrictGuards = FALSE), this commits even if status[c] = "Blocked"!
       /\ dispatchedBlockedCart' = (dispatchedBlockedCart \/ (status[c] = "Blocked"))
       /\ status' = [status EXCEPT ![c] = "Dispatched"]
       /\ lastBatch' = [lastBatch EXCEPT ![c] = nextBatch]
       /\ nextBatch' = nextBatch + 1
       /\ dispatchCart' = "None"
       /\ dispatchStep' = "None"
       /\ flow' = "Succeeded"
       /\ UNCHANGED <<blockReason, blockDialog, releaseAlert, dispatchModal, sessionPrompt>>
  /\ restored' = FALSE
  /\ UNCHANGED <<preflightDispatch, sessionExpired>>

CancelDispatch ==
  /\ flow = "Running"
  /\ dispatchCart # "None"
  /\ dispatchCart' = "None"
  /\ dispatchStep' = "None"
  /\ flow' = "Succeeded"
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       blockDialog, releaseAlert, dispatchModal, sessionPrompt,
       preflightDispatch, sessionExpired, dispatchedBlockedCart
     >>

\* ---------------------------------------------------------------------------
\* Session Prompt (WarehouseState.ConfirmedSessionRefresh / RequestedCloseSessionPrompt)
\* ---------------------------------------------------------------------------

RefreshSession ==
  /\ sessionPrompt # "None"
  /\ sessionPrompt' = "None"
  /\ sessionExpired' = FALSE
  /\ flow' = "Idle"
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       blockDialog, releaseAlert, dispatchModal,
       preflightDispatch, dispatchCart, dispatchStep,
       dispatchedBlockedCart
     >>

CloseSessionPrompt ==
  /\ sessionPrompt # "None"
  /\ sessionPrompt' = "None"
  /\ flow' = "Failed"
  /\ restored' = FALSE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       blockDialog, releaseAlert, dispatchModal,
       preflightDispatch, dispatchCart, dispatchStep,
       sessionExpired, dispatchedBlockedCart
     >>

\* ---------------------------------------------------------------------------
\* Browser History Restore (WarehouseConsoleSpec.restore + CommandFlow.restore)
\* ---------------------------------------------------------------------------

HistoryRestore ==
  /\ preflightDispatch' = "None"
  /\ dispatchCart' = "None"
  /\ dispatchStep' = "None"
  /\ flow' = IF flow = "Running" THEN "Idle" ELSE flow
  /\ restored' = TRUE
  /\ UNCHANGED <<
       status, blockReason, lastBatch, nextBatch,
       blockDialog, releaseAlert, dispatchModal, sessionPrompt,
       sessionExpired, dispatchedBlockedCart
     >>

\* ---------------------------------------------------------------------------
\* Next-State Relation and Temporal Specification
\* ---------------------------------------------------------------------------

Next ==
  \/ ToggleSessionExpired
  \/ \E c \in Carts : ServerToggleInUse(c)
  \/ \E c \in Carts, r \in {"Damage", "Maintenance"} : ServerBlockCart(c, r)
  \/ \E c \in Carts : UnblockCart(c)
  \/ \E c \in Carts : OpenBlockDialog(c)
  \/ CloseBlockDialog
  \/ \E r \in {"Damage", "Maintenance"} : SubmitBlockDialog(r)
  \/ \E c \in Carts : OpenReleaseAlert(c)
  \/ CloseReleaseAlert
  \/ ConfirmReleaseCart
  \/ \E c \in Carts : StartPreflightDispatch(c)
  \/ CompletePreflightDispatch
  \/ CloseDispatchModal
  \/ ConfirmDispatchModal
  \/ AdvanceDispatchStep
  \/ CancelDispatch
  \/ RefreshSession
  \/ CloseSessionPrompt
  \/ HistoryRestore

\* Weak fairness on AdvanceDispatchStep ensures an active dispatch stream
\* cannot be starved indefinitely by unrelated client/server transitions.
Spec ==
  Init /\ [][Next]_vars /\ WF_vars(AdvanceDispatchStep)

\* ---------------------------------------------------------------------------
\* Safety Invariants
\* ---------------------------------------------------------------------------

CartStatusConsistency ==
  \A c \in Carts :
    /\ (status[c] = "Blocked") <=> (blockReason[c] # "None")
    /\ (status[c] = "Dispatched") => (lastBatch[c] > 0)

NoDispatchOfBlockedCart ==
  /\ ~dispatchedBlockedCart
  /\ \A c \in Carts : (status[c] = "Dispatched") => (blockReason[c] = "None")

ModalExclusivity ==
  OpenModalCount <= 1

NoStuckRunningAfterRestore ==
  restored =>
    /\ flow # "Running"
    /\ dispatchCart = "None"
    /\ dispatchStep = "None"
    /\ preflightDispatch = "None"

BatchIdsMonotonic ==
  /\ nextBatch >= 1
  /\ nextBatch <= MaxBatch
  /\ \A c \in Carts : lastBatch[c] < nextBatch

\* ---------------------------------------------------------------------------
\* Temporal Liveness Property
\* ---------------------------------------------------------------------------

EventuallySettles ==
  (flow = "Running") ~> (flow # "Running")

=============================================================================
