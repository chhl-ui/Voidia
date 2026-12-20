export interface FirstOrderCheck {
  id: string
  ok: boolean
  detail: string
}

export interface FirstOrderVerificationSummary {
  efl_abs_diff_mm: number | null
  bfl_abs_diff_mm: number | null
  paraxial_working_f_number_abs_diff: number | null
  oracle: {
    n: number
    phi1_per_mm: number
    phi2_per_mm: number
    phi_total_per_mm: number
    efl_mm: number
    bfl_mm: number
    paraxial_working_f_number: number
  }
  tolerance: { eflAbsMm: number; bflAbsMm: number; paraxialFNumberAbs: number }
}

export interface FirstOrderVerification {
  passed: boolean
  checks: FirstOrderCheck[]
  summary?: FirstOrderVerificationSummary
}

export function verifyFirstOrder(
  baseline: Record<string, unknown>,
  result: unknown,
  options?: { lens?: string },
): FirstOrderVerification
