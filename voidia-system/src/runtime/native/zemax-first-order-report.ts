/**
 * Strict model-facing view of the fixed Zemax first-order probe result.
 *
 * Validates the probe's structured result, runs the pure prescription oracle
 * for the independent EFL/F-number comparison, and returns only an allow-listed
 * receipt. Paths, tokens, process ids and raw ZOS echoes never leave here.
 */
import { computeFirstOrderOracle } from './zemax-first-order-oracle.ts'
import { fail } from './zemax-readonly-shared.ts'

/** Fixed comparison tolerance for the approved samples (mm / F-number units). */
export const ZEMAX_FIRST_ORDER_TOLERANCE = 0.01

function record(v: unknown, field: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(`invalid ${field}`)
  return v as Record<string, unknown>
}

function finiteNumber(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`invalid ${field}`)
  return v
}

function nullableNumber(v: unknown, field: string): number | null {
  if (v === null) return null
  return finiteNumber(v, field)
}

function text(v: unknown, field: string): string {
  if (typeof v !== 'string') fail(`invalid ${field}`)
  return v
}

function flag(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') fail(`invalid ${field}`)
  return v
}

export function buildFirstOrderReport(rawInput: unknown, lensSha256: string): Record<string, unknown> {
  const raw = record(rawInput, 'probe result')
  if (raw.schema !== 'zemax-first-order-v2') fail('fixed probe returned an unexpected schema')
  const lensUnits = text(raw.lens_units, 'lens_units')
  if (lensUnits !== 'Millimeters' || raw.length_unit !== 'mm' || raw.wavelength_unit !== 'um') fail('fixed probe returned unexpected units')
  const fo = record(raw.first_order, 'first_order')
  const efl = finiteNumber(fo.efl_mm, 'first_order.efl_mm')
  const paraxialFno = finiteNumber(fo.paraxial_working_f_number, 'first_order.paraxial_working_f_number')
  const realFno = finiteNumber(fo.real_working_f_number, 'first_order.real_working_f_number')
  const imageHeight = finiteNumber(fo.paraxial_image_height_mm, 'first_order.paraxial_image_height_mm')
  const magnification = finiteNumber(fo.paraxial_magnification, 'first_order.paraxial_magnification')
  const rx = record(raw.prescription, 'prescription')
  const glass = text(rx.glass, 'prescription.glass')
  const thickness = finiteNumber(rx.glass_thickness_mm, 'prescription.glass_thickness_mm')
  const frontRadius = nullableNumber(rx.front_radius_mm, 'prescription.front_radius_mm')
  const backRadius = nullableNumber(rx.back_radius_mm, 'prescription.back_radius_mm')
  const epd = finiteNumber(raw.entrance_pupil_diameter_mm, 'entrance_pupil_diameter_mm')
  const designWavelength = finiteNumber(raw.design_wavelength_um, 'design_wavelength_um')
  const wavelengthCount = finiteNumber(raw.wavelength_count, 'wavelength_count')
  if (!Number.isInteger(wavelengthCount) || wavelengthCount < 1) fail('invalid wavelength_count')
  const surfaceCount = finiteNumber(raw.surface_count, 'surface_count')
  if (!Number.isInteger(surfaceCount) || surfaceCount < 4) fail('invalid surface_count')
  const ldeRows = finiteNumber(raw.lde_rows, 'lde_rows')
  if (!Number.isInteger(ldeRows) || ldeRows !== surfaceCount) fail('surface_count does not match lde_rows')
  if (!Array.isArray(raw.surfaces) || raw.surfaces.length !== surfaceCount) fail('invalid surfaces')
  const allowedRoles = new Set(['object', 'dummy', 'lens_front', 'lens_back', 'image'])
  const surfaces = raw.surfaces.map((v, i) => {
    const s = record(v, `surfaces[${i}]`)
    const index = finiteNumber(s.index, `surfaces[${i}].index`)
    if (index !== i) fail('surface order mismatch')
    const role = text(s.role, `surfaces[${i}].role`)
    if (!allowedRoles.has(role)) fail(`invalid surface role at row ${i}`)
    return {
      index,
      role,
      radius_mm: nullableNumber(s.radius_mm, `surfaces[${i}].radius_mm`),
      is_plane: flag(s.is_plane, `surfaces[${i}].is_plane`),
      thickness_mm: nullableNumber(s.thickness_mm, `surfaces[${i}].thickness_mm`),
      material: text(s.material, `surfaces[${i}].material`),
      semi_diameter_mm: nullableNumber(s.semi_diameter_mm, `surfaces[${i}].semi_diameter_mm`),
    }
  })
  const front = surfaces[Number(rx.front_index)]
  const back = surfaces[Number(rx.back_index)]
  if (front === undefined || front.role !== 'lens_front' || back === undefined || back.role !== 'lens_back') fail('prescription surface indexes do not match the surface order')
  if (front.radius_mm !== frontRadius || back.radius_mm !== backRadius) fail('prescription radii do not match the surface order')
  if (!Array.isArray(raw.materials) || raw.materials.length === 0 || raw.materials.some((m) => typeof m !== 'string')) fail('invalid materials')
  if (!Array.isArray(raw.wavelengths) || raw.wavelengths.length === 0) fail('invalid wavelengths')
  const wavelengths = raw.wavelengths.map((v, i) => {
    const w = record(v, `wavelengths[${i}]`)
    return { index: finiteNumber(w.index, `wavelengths[${i}].index`), um: finiteNumber(w.um, `wavelengths[${i}].um`), weight: nullableNumber(w.weight, `wavelengths[${i}].weight`) }
  })
  const ap = record(raw.entrance_pupil, 'entrance_pupil')
  if (ap.aperture_type !== 'EntrancePupilDiameter' || finiteNumber(ap.diameter_mm, 'entrance_pupil.diameter_mm') !== epd) fail('entrance pupil mapping mismatch')
  // The arithmetic path receives only the frozen prescription fields —
  // never the ZOS first-order tuple above.
  const oracle = computeFirstOrderOracle({
    wavelengthUm: designWavelength, glass, radiusFrontMm: frontRadius, radiusBackMm: backRadius,
    thicknessMm: thickness, entrancePupilDiameterMm: epd,
  })
  const eflAbsDiff = Math.abs(efl - oracle.efl_mm)
  const fnoAbsDiff = Math.abs(paraxialFno - oracle.paraxial_working_f_number)
  const passed = eflAbsDiff < ZEMAX_FIRST_ORDER_TOLERANCE && fnoAbsDiff < ZEMAX_FIRST_ORDER_TOLERANCE
  if (!passed) fail(`dual-path first-order check failed: efl_abs_diff_mm=${eflAbsDiff}, paraxial_working_f_number_abs_diff=${fnoAbsDiff}`)
  // Strict allow-list: no path, pid, token, env or arbitrary ZOS echo leaves the host.
  return {
    schema: 'zemax-first-order-v2',
    lens_name: text(raw.lens_name, 'lens_name'),
    lens_sha256: lensSha256,
    lens_units: lensUnits,
    length_unit: 'mm',
    wavelength_unit: 'um',
    design_wavelength_um: designWavelength,
    design_wavelength_index: 1,
    wavelength_count: wavelengthCount,
    wavelengths,
    glass,
    materials: raw.materials as string[],
    surface_count: surfaceCount,
    lde_rows: ldeRows,
    surfaces,
    prescription: {
      front_index: finiteNumber(rx.front_index, 'prescription.front_index'),
      back_index: finiteNumber(rx.back_index, 'prescription.back_index'),
      front_radius_mm: frontRadius,
      back_radius_mm: backRadius,
      front_is_plane: flag(rx.front_is_plane, 'prescription.front_is_plane'),
      back_is_plane: flag(rx.back_is_plane, 'prescription.back_is_plane'),
      glass_thickness_mm: thickness,
      glass,
    },
    entrance_pupil: { aperture_type: 'EntrancePupilDiameter', aperture_value: finiteNumber(ap.aperture_value, 'entrance_pupil.aperture_value'), diameter_mm: epd },
    entrance_pupil_diameter_mm: epd,
    // Legacy flat keys kept for existing callers.
    surface_1_radius_mm: frontRadius,
    surface_2_radius_mm: backRadius,
    surface_2_is_plane: back.is_plane,
    glass_thickness_mm: thickness,
    efl_mm: efl,
    paraxial_working_f_number: paraxialFno,
    real_working_f_number: realFno,
    paraxial_image_height_mm: imageHeight,
    paraxial_magnification: magnification,
    aperture_type: 'EntrancePupilDiameter',
    aperture_value: finiteNumber(ap.aperture_value, 'entrance_pupil.aperture_value'),
    bfl_mm: oracle.bfl_mm,
    oracle: {
      n: oracle.n,
      phi1_per_mm: oracle.phi1_per_mm,
      phi2_per_mm: oracle.phi2_per_mm,
      phi_total_per_mm: oracle.phi_total_per_mm,
      efl_mm: oracle.efl_mm,
      bfl_mm: oracle.bfl_mm,
      paraxial_working_f_number: oracle.paraxial_working_f_number,
    },
    first_order_check: {
      tolerance_mm: ZEMAX_FIRST_ORDER_TOLERANCE,
      efl_abs_diff_mm: eflAbsDiff,
      paraxial_working_f_number_abs_diff: fnoAbsDiff,
      passed,
    },
  }
}
