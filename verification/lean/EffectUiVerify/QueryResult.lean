namespace EffectUiVerify.QueryResult

inductive AsyncResult (A C : Type) where
  | Initial (waiting : Bool)
  | Success (value : A) (waiting : Bool)
  | Failure (cause : C) (waiting : Bool) (previousSuccess : Option A)
  deriving Repr, DecidableEq, BEq

def isSuccess {A C : Type} : AsyncResult A C → Bool
  | .Success _ _ => true
  | _ => false

def hasPreviousSuccess {A C : Type} : AsyncResult A C → Bool
  | .Failure _ _ (some _) => true
  | _ => false

inductive QueryState (A C : Type) where
  | Initial (waiting : Bool)
  | Failure (cause : C) (waiting : Bool)
  | Ready (data : A) (waiting : Bool) (refreshFailure : Option C)
  deriving Repr, DecidableEq, BEq

def isInitial {A C : Type} : QueryState A C → Bool
  | .Initial _ => true
  | _ => false

def isFailure {A C : Type} : QueryState A C → Bool
  | .Failure _ _ => true
  | _ => false

def isReady {A C : Type} : QueryState A C → Bool
  | .Ready _ _ _ => true
  | _ => false

def read {A C : Type} : AsyncResult A C → QueryState A C
  | .Initial waiting => .Initial waiting
  | .Success value waiting => .Ready value waiting none
  | .Failure cause waiting (some prev) => .Ready prev waiting (some cause)
  | .Failure cause waiting none => .Failure cause waiting

def ssrStatus {A C : Type} (r : AsyncResult A C) : Nat :=
  match read r with
  | .Failure _ _ => 503
  | .Initial _ => 200
  | .Ready _ _ _ => 200

theorem read_disjoint_complete {A C : Type} (r : AsyncResult A C) :
    (isInitial (read r) = true ∧ isFailure (read r) = false ∧ isReady (read r) = false) ∨
    (isInitial (read r) = false ∧ isFailure (read r) = true ∧ isReady (read r) = false) ∨
    (isInitial (read r) = false ∧ isFailure (read r) = false ∧ isReady (read r) = true) := by
  cases r with
  | Initial _ => left; simp [read, isInitial, isFailure, isReady]
  | Success _ _ => right; right; simp [read, isInitial, isFailure, isReady]
  | Failure _ _ prev =>
      cases prev with
      | none => right; left; simp [read, isInitial, isFailure, isReady]
      | some _ => right; right; simp [read, isInitial, isFailure, isReady]

theorem isReady_iff {A C : Type} (r : AsyncResult A C) :
    isReady (read r) = true ↔ isSuccess r = true ∨ hasPreviousSuccess r = true := by
  cases r with
  | Initial _ => simp [read, isReady, isSuccess, hasPreviousSuccess]
  | Success _ _ => simp [read, isReady, isSuccess, hasPreviousSuccess]
  | Failure _ _ prev =>
      cases prev with
      | none => simp [read, isReady, isSuccess, hasPreviousSuccess]
      | some _ => simp [read, isReady, isSuccess, hasPreviousSuccess]

theorem refresh_failure_preserves_data {A C : Type} (cause : C) (waiting : Bool) (prev : A) :
    read (.Failure cause waiting (some prev)) = .Ready prev waiting (some cause) :=
  rfl

theorem http503_iff_failure {A C : Type} (r : AsyncResult A C) :
    ssrStatus r = 503 ↔ isFailure (read r) = true := by
  cases r with
  | Initial _ => simp [ssrStatus, read, isFailure]
  | Success _ _ => simp [ssrStatus, read, isFailure]
  | Failure _ _ prev =>
      cases prev with
      | none => simp [ssrStatus, read, isFailure]
      | some _ => simp [ssrStatus, read, isFailure]

theorem ssrStatus_range {A C : Type} (r : AsyncResult A C) :
    ssrStatus r = 200 ∨ ssrStatus r = 503 := by
  cases r with
  | Initial _ => left; rfl
  | Success _ _ => left; rfl
  | Failure _ _ prev =>
      cases prev with
      | none => right; rfl
      | some _ => left; rfl

end EffectUiVerify.QueryResult
