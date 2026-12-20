/**
 * R3 · Pure arithmetic oracle for the approved thick single-element lenses.
 *
 * This module deliberately accepts only a frozen prescription (radii,
 * thickness, glass, wavelength, entrance pupil). It never receives a ZOS
 * first-order tuple, path, daemon endpoint or token. The same formula is used
 * by the acceptance verifier against a frozen baseline, so a caller cannot
 * mark its own work as passed.
 */
export interface ZemaxFirstOrderPrescription {
  /** Design wavelength in vacuum, micrometres. */
  wavelengthUm: number
  /** Schott catalog glass name, e.g. N-BK7. */
  glass: string
  /** Front (object-side) surface radius in mm; null means plane. */
  radiusFrontMm: number | null
  /** Back (image-side) surface radius in mm; null means plane. */
  radiusBackMm: number | null
  /** Centre thickness of the glass element in mm. */
  thicknessMm: number
  /** Entrance pupil diameter in mm (object at infinity). */
  entrancePupilDiameterMm: number
}

export interface ZemaxFirstOrderOracle {
  n: number
  phi1_per_mm: number
  phi2_per_mm: number
  phi_total_per_mm: number
  efl_mm: number
  bfl_mm: number
  paraxial_working_f_number: number
}

/** Frozen Schott Sellmeier coefficients (lambda in micrometres). */
const ZEMAX_SELLMEIER_GLASSES: Readonly<Record<string, { b: readonly [number, number, number]; c: readonly [number, number, number] }>> = {
  'N-BK7': {
    b: [1.03961212, 0.231792344, 1.01046945],
    c: [0.00600069867, 0.0200179144, 103.560653],
  },
}

function finite(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`[ZEMAX_ORACLE] ${field} must be a finite number`)
  return v
}

function optionalRadius(v: unknown, field: string): number | null {
  if (v === null || v === undefined) return null
  const r = finite(v, field)
  if (Math.abs(r) < 1e-15) return null
  return r
}

export function computeFirstOrderOracle(input: ZemaxFirstOrderPrescription): ZemaxFirstOrderOracle {
  const lam = finite(input.wavelengthUm, 'wavelengthUm')
  if (lam <= 0) throw new Error('[ZEMAX_ORACLE] wavelengthUm must be positive')
  const glass = ZEMAX_SELLMEIER_GLASSES[input.glass]
  if (glass === undefined) throw new Error(`[ZEMAX_ORACLE] unsupported glass: ${String(input.glass)}`)
  const t = finite(input.thicknessMm, 'thicknessMm')
  if (t <= 0) throw new Error('[ZEMAX_ORACLE] thicknessMm must be positive')
  const epd = finite(input.entrancePupilDiameterMm, 'entrancePupilDiameterMm')
  if (epd <= 0) throw new Error('[ZEMAX_ORACLE] entrancePupilDiameterMm must be positive')
  const r1 = optionalRadius(input.radiusFrontMm, 'radiusFrontMm')
  const r2 = optionalRadius(input.radiusBackMm, 'radiusBackMm')
  if (r1 === null && r2 === null) throw new Error('[ZEMAX_ORACLE] at least one surface must be curved')

  const l2 = lam * lam
  let n2 = 1
  for (let i = 0; i < 3; i += 1) n2 += glass.b[i]! * l2 / (l2 - glass.c[i]!)
  if (!(n2 > 1)) throw new Error('[ZEMAX_ORACLE] degenerate Sellmeier index')
  const n = Math.sqrt(n2)

  const phi1 = r1 === null ? 0 : (n - 1) / r1
  const phi2 = r2 === null ? 0 : (1 - n) / r2
  const phiTotal = phi1 + phi2 - (t / n) * phi1 * phi2
  if (!(Number.isFinite(phiTotal)) || Math.abs(phiTotal) < 1e-15) throw new Error('[ZEMAX_ORACLE] system has no finite optical power')
  const efl = 1 / phiTotal
  const bfl = (1 - (t * phi1) / n) / phiTotal
  const fno = efl / epd
  for (const [name, value] of [['efl_mm', efl], ['bfl_mm', bfl], ['paraxial_working_f_number', fno]] as const) {
    finite(value, name)
  }
  return { n, phi1_per_mm: phi1, phi2_per_mm: phi2, phi_total_per_mm: phiTotal, efl_mm: efl, bfl_mm: bfl, paraxial_working_f_number: fno }
}
