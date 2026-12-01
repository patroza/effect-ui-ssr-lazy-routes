namespace EffectUiProofs.SchemaFormReindex

/-- Index remapping corresponding to `reindexPathAfterMove` in `src/form/SchemaForm.ts:190-203`. -/
def reindexMove (fromIdx toIdx i : Nat) : Nat :=
  if fromIdx = toIdx then
    i
  else if i = fromIdx then
    toIdx
  else if fromIdx < toIdx ∧ fromIdx < i ∧ i ≤ toIdx then
    i - 1
  else if toIdx < fromIdx ∧ toIdx ≤ i ∧ i < fromIdx then
    i + 1
  else
    i

/-- Index remapping corresponding to `reindexPathAfterRemove` in `src/form/SchemaForm.ts:181-187`. -/
def reindexRemove (removedIdx i : Nat) : Option Nat :=
  if i = removedIdx then
    none
  else if removedIdx < i then
    some (i - 1)
  else
    some i

/-- Moving `fromIdx -> toIdx` and then `toIdx -> fromIdx` is the identity on indices `< n`. -/
theorem reindexMove_involution (n fromIdx toIdx i : Nat)
    (_hFrom : fromIdx < n) (_hTo : toIdx < n) (_hi : i < n) :
    reindexMove toIdx fromIdx (reindexMove fromIdx toIdx i) = i := by
  by_cases hEq : fromIdx = toIdx
  · simp [reindexMove, hEq]
  · have hNe : toIdx ≠ fromIdx := fun h => hEq h.symm
    by_cases hi : i = fromIdx
    · simp [reindexMove, hEq, hNe, hi]
    · by_cases h1 : fromIdx < toIdx ∧ fromIdx < i ∧ i ≤ toIdx
      · have hstep : reindexMove fromIdx toIdx i = i - 1 := by
          simp [reindexMove, hEq, hi, h1]
        rw [hstep]
        unfold reindexMove
        split
        · omega
        · split
          · omega
          · split
            · omega
            · split <;> omega
      · by_cases h2 : toIdx < fromIdx ∧ toIdx ≤ i ∧ i < fromIdx
        · have hstep : reindexMove fromIdx toIdx i = i + 1 := by
            simp [reindexMove, hEq, hi, h1, h2]
          rw [hstep]
          unfold reindexMove
          split
          · omega
          · split
            · omega
            · split
              · omega
              · split <;> omega
        · have hstep : reindexMove fromIdx toIdx i = i := by
            simp [reindexMove, hEq, hi, h1, h2]
          rw [hstep]
          unfold reindexMove
          split
          · omega
          · split
            · omega
            · split
              · omega
              · split <;> omega

/-- Moving an element within `[0, n)` keeps every index in `[0, n)`. -/
theorem reindexMove_lt (n fromIdx toIdx i : Nat)
    (hFrom : fromIdx < n) (hTo : toIdx < n) (hi : i < n) :
    reindexMove fromIdx toIdx i < n := by
  unfold reindexMove
  split
  · omega
  · split
    · omega
    · split
      · omega
      · split <;> omega

/-- `reindexMove` is injective on `[0, n)`. -/
theorem reindexMove_injective (n fromIdx toIdx i j : Nat)
    (hFrom : fromIdx < n) (hTo : toIdx < n) (hi : i < n) (hj : j < n)
    (h : reindexMove fromIdx toIdx i = reindexMove fromIdx toIdx j) :
    i = j := by
  have h1 := reindexMove_involution n fromIdx toIdx i hFrom hTo hi
  have h2 := reindexMove_involution n fromIdx toIdx j hFrom hTo hj
  rw [h] at h1
  rw [h2] at h1
  exact h1.symm

/-- `reindexRemove` drops an index if and only if it is the removed index. -/
theorem reindexRemove_none_iff (r i : Nat) :
    reindexRemove r i = none ↔ i = r := by
  unfold reindexRemove
  split
  · simp_all
  · split <;> simp_all

/-- Surviving indices after removing `r < n` remain strictly below `n - 1`. -/
theorem reindexRemove_lt (n r i j : Nat)
    (hr : r < n) (hi : i < n) (h : reindexRemove r i = some j) :
    j < n - 1 := by
  unfold reindexRemove at h
  split at h
  · cases h
  · split at h <;> (simp only [Option.some.injEq] at h; omega)

/-- `reindexRemove` is injective on surviving indices. -/
theorem reindexRemove_injective (r i j k : Nat)
    (hi : reindexRemove r i = some k) (hj : reindexRemove r j = some k) :
    i = j := by
  unfold reindexRemove at hi hj
  split at hi
  · cases hi
  · split at hj
    · cases hj
    · split at hi <;> split at hj <;> (simp only [Option.some.injEq] at hi hj; omega)

end EffectUiProofs.SchemaFormReindex
