namespace EffectUiVerify.CommandFlow

inductive CommandFlowState (Intent Draft Prog Res Err : Type) where
  | Idle
  | Prompting (intent : Intent) (draft : Draft)
  | Running (intent : Intent) (attempt : Nat) (progress : Option Prog)
  | Succeeded (intent : Intent) (result : Res)
  | Failed (intent : Intent) (draft : Option Draft) (error : Err) (attempt : Nat)
  deriving Repr, DecidableEq, BEq

def previousAttempt {Intent Draft Prog Res Err : Type} :
    CommandFlowState Intent Draft Prog Res Err → Nat
  | .Running _ attempt _ => attempt
  | .Failed _ _ _ attempt => attempt
  | .Idle => 0
  | .Prompting _ _ => 0
  | .Succeeded _ _ => 0

def openPrompt {Intent Draft Prog Res Err : Type} (intent : Intent) (draft : Draft) :
    CommandFlowState Intent Draft Prog Res Err :=
  .Prompting intent draft

def updateDraft {Intent Draft Prog Res Err : Type}
    (s : CommandFlowState Intent Draft Prog Res Err) (f : Draft → Draft) :
    CommandFlowState Intent Draft Prog Res Err :=
  match s with
  | .Prompting intent draft => .Prompting intent (f draft)
  | other => other

def cancelPrompt {Intent Draft Prog Res Err : Type} :
    CommandFlowState Intent Draft Prog Res Err → CommandFlowState Intent Draft Prog Res Err
  | .Prompting _ _ => .Idle
  | other => other

def start {Intent Draft Prog Res Err : Type}
    (s : CommandFlowState Intent Draft Prog Res Err) (intent : Intent)
    (initialProgress : Option Prog := none) :
    CommandFlowState Intent Draft Prog Res Err :=
  .Running intent (previousAttempt s + 1) initialProgress

def startFromPrompt {Intent Draft Prog Res Err : Type}
    (s : CommandFlowState Intent Draft Prog Res Err)
    (initialProgress : Option Prog := none) :
    CommandFlowState Intent Draft Prog Res Err :=
  match s with
  | .Prompting intent _ => .Running intent 1 initialProgress
  | other => other

def progressed {Intent Draft Prog Res Err : Type}
    (s : CommandFlowState Intent Draft Prog Res Err) (progress : Prog) :
    CommandFlowState Intent Draft Prog Res Err :=
  match s with
  | .Running intent attempt _ => .Running intent attempt (some progress)
  | other => other

def succeeded {Intent Draft Prog Res Err : Type} (intent : Intent) (result : Res) :
    CommandFlowState Intent Draft Prog Res Err :=
  .Succeeded intent result

def failed {Intent Draft Prog Res Err : Type}
    (s : CommandFlowState Intent Draft Prog Res Err) (intent : Intent) (error : Err)
    (draftOverride : Option Draft := none) :
    CommandFlowState Intent Draft Prog Res Err :=
  let inheritedDraft := match s with
    | .Prompting _ d => some d
    | _ => none
  let nextDraft := match draftOverride with
    | some d => some d
    | none => inheritedDraft
  .Failed intent nextDraft error (Nat.max 1 (previousAttempt s))

def cancelRunning {Intent Draft Prog Res Err : Type} :
    CommandFlowState Intent Draft Prog Res Err → CommandFlowState Intent Draft Prog Res Err
  | .Running _ _ _ => .Idle
  | other => other

def dismiss {Intent Draft Prog Res Err : Type} :
    CommandFlowState Intent Draft Prog Res Err :=
  .Idle

def restore {Intent Draft Prog Res Err : Type} (preserve : Bool) :
    CommandFlowState Intent Draft Prog Res Err → CommandFlowState Intent Draft Prog Res Err
  | .Running _ _ _ => .Idle
  | .Prompting intent draft => if preserve then .Prompting intent draft else .Idle
  | other => other

def isRunning {Intent Draft Prog Res Err : Type} :
    CommandFlowState Intent Draft Prog Res Err → Bool
  | .Running _ _ _ => true
  | _ => false

def isPrompting {Intent Draft Prog Res Err : Type} :
    CommandFlowState Intent Draft Prog Res Err → Bool
  | .Prompting _ _ => true
  | _ => false

inductive Step {Intent Draft Prog Res Err : Type} :
    CommandFlowState Intent Draft Prog Res Err →
    CommandFlowState Intent Draft Prog Res Err → Prop where
  | openPrompt (s : CommandFlowState Intent Draft Prog Res Err) (intent : Intent) (draft : Draft) :
      Step s (openPrompt intent draft)
  | updateDraft (s : CommandFlowState Intent Draft Prog Res Err) (f : Draft → Draft) :
      Step s (updateDraft s f)
  | cancelPrompt (s : CommandFlowState Intent Draft Prog Res Err) :
      Step s (cancelPrompt s)
  | start (s : CommandFlowState Intent Draft Prog Res Err) (intent : Intent) (p : Option Prog) :
      Step s (start s intent p)
  | startFromPrompt (s : CommandFlowState Intent Draft Prog Res Err) (p : Option Prog) :
      Step s (startFromPrompt s p)
  | progressed (s : CommandFlowState Intent Draft Prog Res Err) (p : Prog) :
      Step s (progressed s p)
  | succeeded (s : CommandFlowState Intent Draft Prog Res Err) (intent : Intent) (res : Res) :
      Step s (succeeded intent res)
  | failed (s : CommandFlowState Intent Draft Prog Res Err) (intent : Intent) (err : Err) (d : Option Draft) :
      Step s (failed s intent err d)
  | cancelRunning (s : CommandFlowState Intent Draft Prog Res Err) :
      Step s (cancelRunning s)
  | dismiss (s : CommandFlowState Intent Draft Prog Res Err) :
      Step s dismiss
  | restore (s : CommandFlowState Intent Draft Prog Res Err) (preserve : Bool) :
      Step s (restore preserve s)

inductive Reachable {Intent Draft Prog Res Err : Type} :
    CommandFlowState Intent Draft Prog Res Err → Prop where
  | idle : Reachable .Idle
  | step {s s' : CommandFlowState Intent Draft Prog Res Err} :
      Reachable s → Step s s' → Reachable s'

def AttemptPos {Intent Draft Prog Res Err : Type} :
    CommandFlowState Intent Draft Prog Res Err → Prop
  | .Running _ attempt _ => attempt ≥ 1
  | .Failed _ _ _ attempt => attempt ≥ 1
  | .Idle => True
  | .Prompting _ _ => True
  | .Succeeded _ _ => True

theorem restore_not_running {Intent Draft Prog Res Err : Type}
    (preserve : Bool) (s : CommandFlowState Intent Draft Prog Res Err) :
    isRunning (restore preserve s) = false := by
  cases s with
  | Prompting _ _ => cases preserve <;> rfl
  | Idle | Running _ _ _ | Succeeded _ _ | Failed _ _ _ _ => rfl

theorem restore_idempotent {Intent Draft Prog Res Err : Type}
    (preserve : Bool) (s : CommandFlowState Intent Draft Prog Res Err) :
    restore preserve (restore preserve s) = restore preserve s := by
  cases s with
  | Prompting _ _ => cases preserve <;> rfl
  | Idle | Running _ _ _ | Succeeded _ _ | Failed _ _ _ _ => rfl

theorem restore_prompting_iff {Intent Draft Prog Res Err : Type}
    (preserve : Bool) (s : CommandFlowState Intent Draft Prog Res Err) :
    isPrompting (restore preserve s) = true ↔ preserve = true ∧ isPrompting s = true := by
  cases s with
  | Prompting _ _ => cases preserve <;> simp [restore, isPrompting]
  | Idle | Running _ _ _ | Succeeded _ _ | Failed _ _ _ _ => simp [restore, isPrompting]

theorem step_preserves_attemptPos {Intent Draft Prog Res Err : Type}
    {s s' : CommandFlowState Intent Draft Prog Res Err}
    (hs : AttemptPos s) (hstep : Step s s') : AttemptPos s' := by
  cases hstep with
  | openPrompt => trivial
  | updateDraft =>
      cases s with
      | Prompting _ _ => trivial
      | Idle | Running _ _ _ | Succeeded _ _ | Failed _ _ _ _ => exact hs
  | cancelPrompt =>
      cases s with
      | Prompting _ _ => trivial
      | Idle | Running _ _ _ | Succeeded _ _ | Failed _ _ _ _ => exact hs
  | start _ _ =>
      simp [start, AttemptPos]
  | startFromPrompt =>
      cases s with
      | Prompting _ _ => simp [startFromPrompt, AttemptPos]
      | Idle | Running _ _ _ | Succeeded _ _ | Failed _ _ _ _ => exact hs
  | progressed =>
      cases s with
      | Running _ _ _ => simpa [progressed, AttemptPos] using hs
      | Idle | Prompting _ _ | Succeeded _ _ | Failed _ _ _ _ => exact hs
  | succeeded => trivial
  | failed =>
      simp [failed, AttemptPos, Nat.le_max_left]
  | cancelRunning =>
      cases s with
      | Running _ _ _ => trivial
      | Idle | Prompting _ _ | Succeeded _ _ | Failed _ _ _ _ => exact hs
  | dismiss => trivial
  | restore preserve =>
      cases s with
      | Running _ _ _ => trivial
      | Prompting _ _ => cases preserve <;> trivial
      | Idle | Succeeded _ _ | Failed _ _ _ _ => exact hs

theorem reachable_attempt_pos {Intent Draft Prog Res Err : Type}
    {s : CommandFlowState Intent Draft Prog Res Err} (h : Reachable s) : AttemptPos s := by
  induction h with
  | idle => trivial
  | step _ hstep ih => exact step_preserves_attemptPos ih hstep

theorem reachable_running_attempt_pos {Intent Draft Prog Res Err : Type}
    {intent : Intent} {attempt : Nat} {prog : Option Prog}
    (h : Reachable (.Running intent attempt prog : CommandFlowState Intent Draft Prog Res Err)) :
    attempt ≥ 1 :=
  reachable_attempt_pos h

theorem reachable_failed_attempt_pos {Intent Draft Prog Res Err : Type}
    {intent : Intent} {draft : Option Draft} {error : Err} {attempt : Nat}
    (h : Reachable (.Failed intent draft error attempt : CommandFlowState Intent Draft Prog Res Err)) :
    attempt ≥ 1 :=
  reachable_attempt_pos h

theorem start_from_failed_increments_attempt {Intent Draft Prog Res Err : Type}
    (intent₁ intent₂ : Intent) (draft : Option Draft) (error : Err) (attempt : Nat) (prog : Option Prog) :
    ∃ nextAttempt,
      start (.Failed intent₁ draft error attempt : CommandFlowState Intent Draft Prog Res Err) intent₂ prog =
        .Running intent₂ nextAttempt prog ∧ attempt < nextAttempt := by
  refine ⟨attempt + 1, rfl, ?_⟩
  omega

theorem failed_preserves_prompt_draft {Intent Draft Prog Res Err : Type}
    (pIntent fIntent : Intent) (draft : Draft) (error : Err) :
    failed (.Prompting pIntent draft : CommandFlowState Intent Draft Prog Res Err) fIntent error none =
      .Failed fIntent (some draft) error 1 := by
  rfl

end EffectUiVerify.CommandFlow
