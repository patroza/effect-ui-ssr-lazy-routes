namespace EffectUiProofs.CommandFlow

/-- State machine union modeling `CommandFlowState` in `src/workflow/CommandFlow.ts`. -/
inductive FlowState (Intent Draft Prog Res Err : Type) where
  | idle
  | prompting (intent : Intent) (draft : Draft)
  | running (intent : Intent) (attempt : Nat) (progress : Option Prog)
  | succeeded (intent : Intent) (result : Res)
  | failed (intent : Intent) (draft : Option Draft) (error : Err) (attempt : Nat)

variable {Intent Draft Prog Res Err : Type}

def previousAttempt : FlowState Intent Draft Prog Res Err → Nat
  | .running _ attempt _ => attempt
  | .failed _ _ _ attempt => attempt
  | .idle => 0
  | .prompting _ _ => 0
  | .succeeded _ _ => 0

def start (flow : FlowState Intent Draft Prog Res Err) (intent : Intent)
    (initialProgress : Option Prog := none) : FlowState Intent Draft Prog Res Err :=
  .running intent (previousAttempt flow + 1) initialProgress

def failed (flow : FlowState Intent Draft Prog Res Err) (intent : Intent)
    (error : Err) (draft : Option Draft := none) : FlowState Intent Draft Prog Res Err :=
  let nextDraft :=
    match draft with
    | some d => some d
    | none =>
      match flow with
      | .prompting _ d => some d
      | _ => none
  .failed intent nextDraft error (max 1 (previousAttempt flow))

def restore (preservePrompt : Bool := false) :
    FlowState Intent Draft Prog Res Err → FlowState Intent Draft Prog Res Err
  | .running _ _ _ => .idle
  | .prompting intent draft => if preservePrompt then .prompting intent draft else .idle
  | flow => flow

def isRunning : FlowState Intent Draft Prog Res Err → Bool
  | .running _ _ _ => true
  | _ => false

def isPrompting : FlowState Intent Draft Prog Res Err → Bool
  | .prompting _ _ => true
  | _ => false

def attemptOf : FlowState Intent Draft Prog Res Err → Nat
  | .running _ attempt _ => attempt
  | .failed _ _ _ attempt => attempt
  | _ => 0

/-- History `restore` is idempotent for every state and configuration. -/
theorem restore_idempotent (preservePrompt : Bool)
    (flow : FlowState Intent Draft Prog Res Err) :
    restore preservePrompt (restore preservePrompt flow) = restore preservePrompt flow := by
  cases flow <;> cases preservePrompt <;> rfl

/-- History `restore` never leaves a flow in the `running` state. -/
theorem restore_not_running (preservePrompt : Bool)
    (flow : FlowState Intent Draft Prog Res Err) :
    isRunning (restore preservePrompt flow) = false := by
  cases flow <;> cases preservePrompt <;> rfl

/-- By default (`preservePrompt = false`), `restore` clears any transient prompt. -/
theorem restore_clears_prompt_default
    (flow : FlowState Intent Draft Prog Res Err) :
    isPrompting (restore false flow) = false := by
  cases flow <;> rfl

/-- Starting a command always yields a strictly positive attempt counter (`≥ 1`). -/
theorem start_attempt_pos (flow : FlowState Intent Draft Prog Res Err)
    (intent : Intent) (initialProgress : Option Prog) :
    0 < attemptOf (start flow intent initialProgress) := by
  dsimp only [start, attemptOf]
  omega

/-- Recording a command failure always yields a strictly positive attempt counter (`≥ 1`). -/
theorem failed_attempt_pos (flow : FlowState Intent Draft Prog Res Err)
    (intent : Intent) (error : Err) (draft : Option Draft) :
    0 < attemptOf (failed flow intent error draft) := by
  dsimp only [failed, attemptOf]
  omega

end EffectUiProofs.CommandFlow
