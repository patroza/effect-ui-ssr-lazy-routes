namespace EffectUiVerify.SchemaFormPaths

inductive Segment where
  | field (name : String)
  | idx (n : Nat)
  deriving Repr, DecidableEq, BEq

abbrev Path := List Segment

def splitIndexedSuffix : Path → Path → Option (Nat × Path)
  | .idx k :: tail, [] => some (k, tail)
  | p :: ps, a :: as => if p = a then splitIndexedSuffix ps as else none
  | _, _ => none

def moveIndex (k fromIdx toIdx : Nat) : Nat :=
  if fromIdx = toIdx then k
  else if k = fromIdx then toIdx
  else if fromIdx < toIdx then
    if fromIdx < k then
      if k ≤ toIdx then k - 1 else k
    else k
  else
    if toIdx ≤ k then
      if k < fromIdx then k + 1 else k
    else k

def reindexAfterMove (p a : Path) (fromIdx toIdx : Nat) : Path :=
  if fromIdx = toIdx then p
  else match splitIndexedSuffix p a with
    | none => p
    | some (k, tail) => a ++ .idx (moveIndex k fromIdx toIdx) :: tail

def reindexAfterRemove (p a : Path) (removedIdx : Nat) : Option Path :=
  match splitIndexedSuffix p a with
  | none => some p
  | some (k, tail) =>
      if k = removedIdx then none
      else if removedIdx < k then some (a ++ .idx (k - 1) :: tail)
      else some p

def hasSegmentPrefix (p prefixPath : Path) : Bool :=
  match prefixPath with
  | [] => true
  | x :: xs =>
      match p with
      | [] => false
      | y :: ys => decide (x = y) && hasSegmentPrefix ys xs

abbrev ErrorMap := List (Path × List String)

def dropServerErrorsUnder (errors : ErrorMap) (editedPath : Path) : ErrorMap :=
  errors.filter (fun entry => !(decide (entry.1 = editedPath) || hasSegmentPrefix entry.1 editedPath))

def addUnique (paths : List Path) (item : Path) : List Path :=
  if paths.contains item then paths else paths ++ [item]

def remapPathList (paths : List Path) (mapper : Path → Option Path) : List Path :=
  paths.foldl
    (fun acc p =>
      match mapper p with
      | none => acc
      | some mapped => addUnique acc mapped)
    []

def remapErrorRecord (errors : ErrorMap) (arrayPath : Path) (mapper : Path → Option Path) : ErrorMap :=
  errors.foldl
    (fun acc (key, msgs) =>
      match mapper key with
      | none => acc
      | some mapped =>
          if mapped = arrayPath || msgs.isEmpty then acc
          else (acc.filter (fun (k, _) => k ≠ mapped)) ++ [(mapped, msgs)])
    []

def renderSegment : Segment → String
  | .field name => name
  | .idx n => toString n

def renderPath (p : Path) : String :=
  String.intercalate "." (p.map renderSegment)

def isDigitsOnly (s : String) : Bool :=
  !s.isEmpty && s.toList.all Char.isDigit

def parseSegment (s : String) : Segment :=
  if isDigitsOnly s then
    match s.toNat? with
    | some n => .idx n
    | none => .field s
  else .field s

def parsePath (s : String) : Path :=
  if s.isEmpty then [] else (s.splitOn ".").map parseSegment

theorem splitIndexedSuffix_append (a : Path) (k : Nat) (tail : Path) :
    splitIndexedSuffix (a ++ .idx k :: tail) a = some (k, tail) := by
  induction a with
  | nil => rfl
  | cons x xs ih => simp [splitIndexedSuffix, ih]

theorem eq_append_of_splitIndexedSuffix :
    ∀ {p a : Path} {k : Nat} {tail : Path},
      splitIndexedSuffix p a = some (k, tail) → p = a ++ .idx k :: tail
  | [], [], _, _, h => by simp [splitIndexedSuffix] at h
  | .field _ :: _, [], _, _, h => by simp [splitIndexedSuffix] at h
  | .idx _ :: _, [], _, _, h => by
      simp [splitIndexedSuffix] at h
      rcases h with ⟨rfl, rfl⟩
      rfl
  | [], _ :: _, _, _, h => by simp [splitIndexedSuffix] at h
  | p :: ps, a :: as, k, tail, h => by
      simp only [splitIndexedSuffix] at h
      split at h
      · rename_i hEq
        subst hEq
        have ih := eq_append_of_splitIndexedSuffix h
        simp [ih]
      · cases h

theorem moveIndex_self (k i : Nat) : moveIndex k i i = k := by
  simp [moveIndex]

theorem moveIndex_inv (k i j : Nat) : moveIndex (moveIndex k i j) j i = k := by
  by_cases hij : i = j
  · subst hij; simp [moveIndex]
  · have hji : j ≠ i := Ne.symm hij
    by_cases hki : k = i
    · subst hki; simp [moveIndex, hij, hji]
    · by_cases hlt : i < j
      · have hnot : ¬(j < i) := by omega
        by_cases hik : i < k
        · by_cases hkj : k ≤ j
          · simp [moveIndex, hij, hji, hki, hlt, hnot, hik, hkj]
            have hm1 : k - 1 ≠ j := by omega
            have hm2 : i ≤ k - 1 := by omega
            have hm3 : k - 1 < j := by omega
            simp [hm1, hm2, hm3]
            omega
          · simp [moveIndex, hij, hji, hki, hlt, hnot, hik, hkj]
            have hm1 : k ≠ j := by omega
            have hm2 : ¬(k < j) := by omega
            simp [hm1, hm2]
        · simp [moveIndex, hij, hji, hki, hlt, hnot, hik]
          have hm1 : k ≠ j := by omega
          have hm2 : ¬(i ≤ k) := by omega
          simp [hm1, hm2]
      · have hjlt : j < i := by omega
        by_cases hjk : j ≤ k
        · by_cases hkiLt : k < i
          · simp [moveIndex, hij, hji, hki, hlt, hjlt, hjk, hkiLt]
            have hm1 : k + 1 ≠ j := by omega
            have hm2 : j < k + 1 := by omega
            have hm3 : k + 1 ≤ i := by omega
            simp [hm1, hm2, hm3]
          · simp [moveIndex, hij, hji, hki, hlt, hjlt, hjk, hkiLt]
            have hm1 : k ≠ j := by omega
            have hm2 : ¬(k ≤ i) := by omega
            simp [hm1, hm2]
        · simp [moveIndex, hij, hji, hki, hlt, hjlt, hjk]
          have hm1 : k ≠ j := by omega
          have hm2 : ¬(j < k) := by omega
          simp [hm1, hm2]

theorem reindexAfterMove_self (p a : Path) (i : Nat) :
    reindexAfterMove p a i i = p := by
  simp [reindexAfterMove]

theorem reindexAfterMove_inv (p a : Path) (i j : Nat) :
    reindexAfterMove (reindexAfterMove p a i j) a j i = p := by
  by_cases hij : i = j
  · subst hij; simp [reindexAfterMove]
  · have hji : j ≠ i := Ne.symm hij
    simp only [reindexAfterMove, hij, hji, ↓reduceIte]
    cases hsplit : splitIndexedSuffix p a with
    | none => simp [hsplit]
    | some pair =>
        rcases pair with ⟨k, tail⟩
        simp [splitIndexedSuffix_append, moveIndex_inv]
        exact (eq_append_of_splitIndexedSuffix hsplit).symm

theorem reindexAfterRemove_lt (a tail : Path) (k removedIdx : Nat) (hlt : k < removedIdx) :
    reindexAfterRemove (a ++ .idx k :: tail) a removedIdx = some (a ++ .idx k :: tail) := by
  have hne : k ≠ removedIdx := by omega
  have hnot : ¬(removedIdx < k) := by omega
  simp [reindexAfterRemove, splitIndexedSuffix_append, hne, hnot]

theorem reindexAfterRemove_eq (a tail : Path) (removedIdx : Nat) :
    reindexAfterRemove (a ++ .idx removedIdx :: tail) a removedIdx = none := by
  simp [reindexAfterRemove, splitIndexedSuffix_append]

theorem reindexAfterRemove_gt (a tail : Path) (k removedIdx : Nat) (hgt : removedIdx < k) :
    reindexAfterRemove (a ++ .idx k :: tail) a removedIdx = some (a ++ .idx (k - 1) :: tail) := by
  have hne : k ≠ removedIdx := by omega
  simp [reindexAfterRemove, splitIndexedSuffix_append, hne, hgt]

theorem hasSegmentPrefix_iff_append :
    ∀ (prefixPath p : Path), hasSegmentPrefix p prefixPath = true ↔ ∃ tail, p = prefixPath ++ tail
  | [], p => ⟨fun _ => ⟨p, rfl⟩, fun _ => by simp [hasSegmentPrefix]⟩
  | _ :: _, [] => by simp [hasSegmentPrefix]
  | x :: xs, y :: ys => by
      simp only [hasSegmentPrefix, Bool.and_eq_true, decide_eq_true_eq, List.cons_append]
      rw [hasSegmentPrefix_iff_append xs ys]
      constructor
      · rintro ⟨hxy, tail, htail⟩
        exact ⟨tail, by simp [hxy, htail]⟩
      · rintro ⟨tail, hcons⟩
        injection hcons with hhead hrest
        exact ⟨hhead.symm, tail, hrest⟩

theorem hasSegmentPrefix_split (p editedPath : Path) :
    hasSegmentPrefix p editedPath = true ↔
      p = editedPath ∨ ∃ seg tail, p = editedPath ++ seg :: tail := by
  rw [hasSegmentPrefix_iff_append editedPath p]
  constructor
  · rintro ⟨tail, rfl⟩
    cases tail with
    | nil => left; simp
    | cons seg rest => right; exact ⟨seg, rest, rfl⟩
  · intro h
    rcases h with rfl | ⟨seg, tail, rfl⟩
    · exact ⟨[], by simp⟩
    · exact ⟨seg :: tail, rfl⟩

theorem cleared_bool_iff (k editedPath : Path) :
    (!(decide (k = editedPath) || hasSegmentPrefix k editedPath)) = true ↔
      k ≠ editedPath ∧ ∀ seg tail, k ≠ editedPath ++ seg :: tail := by
  cases hk : decide (k = editedPath) <;> cases hp : hasSegmentPrefix k editedPath
  · have hne : k ≠ editedPath := by
      intro h
      subst h
      simp at hk
    have hnotPref : ∀ seg tail, k ≠ editedPath ++ seg :: tail := by
      intro seg tail heq
      have htrue : hasSegmentPrefix k editedPath = true :=
        (hasSegmentPrefix_split k editedPath).mpr (Or.inr ⟨seg, tail, heq⟩)
      rw [htrue] at hp
      cases hp
    simp [hne, hnotPref]
  · have hsplit := (hasSegmentPrefix_split k editedPath).mp hp
    rcases hsplit with heq | ⟨seg, tail, heq⟩
    · simp [heq]
    · constructor
      · intro h; cases h
      · intro ⟨_, htail⟩; exact False.elim (htail seg tail heq)
  · have heq : k = editedPath := of_decide_eq_true hk
    simp [heq]
  · have heq : k = editedPath := of_decide_eq_true hk
    simp [heq]

theorem dropServerErrorsUnder_spec (errors : ErrorMap) (editedPath : Path) (entry : Path × List String) :
    entry ∈ dropServerErrorsUnder errors editedPath ↔
      entry ∈ errors ∧ entry.1 ≠ editedPath ∧ (∀ seg tail, entry.1 ≠ editedPath ++ seg :: tail) := by
  simp only [dropServerErrorsUnder, List.mem_filter, cleared_bool_iff]

theorem dropServerErrorsUnder_sibling_preserved (msgs₁ msgs₂ msgs₃ : List String) :
    dropServerErrorsUnder
      [ ([.field "item"], msgs₁)
      , ([.field "item", .field "sku"], msgs₂)
      , ([.field "items", .idx 0], msgs₃) ]
      [.field "item"]
    = [ ([.field "items", .idx 0], msgs₃) ] := by
  rfl

end EffectUiVerify.SchemaFormPaths
