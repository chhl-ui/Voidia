#!/usr/bin/env node
/**
 * R3 · independent acceptance verifier for a structured Zemax first-order receipt.
 *
 * Reads a frozen baseline (never a model-written "passed" flag) and recomputes
 * the expected EFL/BFL/F# with the pure arithmetic oracle. It also checks the
 * receipt's units, material, surface order/radii/thickness, and — when given
 * --lens — that the source lens bytes still match the frozen hash.
 *
 * Usage:
 *   node scripts/zemax/verify-first-order.mjs --baseline=<frozen.json> \
 *     --result=<first_order-receipt.json> --lens=<source.zmx>
 * Exit 0 only when every check passes.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { computeFirstOrderOracle } from '../../src/runtime/native/zemax-first-order-oracle.ts'

function isObj(v) { return typeof v === 'object' && v !== null && !Array.isArray(v) }
function num(v) { return typeof v === 'number' && Number.isFinite(v) }
function close(a, b, tol = 1e-9) {
  if (a === null || a === undefined) return b === null || b === undefined
  if (b === null || b === undefined) return false
  return num(a) && num(b) && Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b))
}
function sha256File(path) { return createHash('sha256').update(readFileSync(path)).digest('hex') }

export function verifyFirstOrder(baseline, result, options = {}) {
  const checks = []
  const check = (id, ok, detail = '') => { checks.push({ id, ok: Boolean(ok), detail: String(detail) }) }
  const validateBaseline = () => {
    if (!isObj(baseline) || baseline.schema !== 'zemax-frozen-baseline-v1') throw new Error('baseline schema is not zemax-frozen-baseline-v1')
    if (!isObj(baseline.lens) || typeof baseline.lens.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(baseline.lens.sha256)) throw new Error('baseline.lens.sha256 missing')
    if (!isObj(baseline.tolerance)) throw new Error('baseline.tolerance missing')
    for (const k of ['eflAbsMm', 'bflAbsMm', 'paraxialFNumberAbs']) if (!num(baseline.tolerance[k]) || baseline.tolerance[k] <= 0) throw new Error(`baseline.tolerance.${k} invalid`)
    if (!isObj(baseline.radii) || !isObj(baseline.units) || !Array.isArray(baseline.surfaceOrder)) throw new Error('baseline is incomplete')
  }
  try { validateBaseline() } catch (e) { check('baseline', false, e.message); return { passed: false, checks } }

  let oracle
  try {
    oracle = computeFirstOrderOracle({
      wavelengthUm: baseline.designWavelengthUm, glass: baseline.glass,
      radiusFrontMm: baseline.radii.frontMm, radiusBackMm: baseline.radii.backMm,
      thicknessMm: baseline.thicknessMm, entrancePupilDiameterMm: baseline.entrancePupilDiameterMm,
    })
    check('baseline.oracle', true, 'arithmetic oracle computed from frozen prescription only')
    const exp = baseline.independentExpectation
    if (isObj(exp)) {
      const ok = close(exp.efl_mm, oracle.efl_mm, 1e-9) && close(exp.bfl_mm, oracle.bfl_mm, 1e-9) && close(exp.paraxial_working_f_number, oracle.paraxial_working_f_number, 1e-9)
      check('baseline.self_consistent', ok, ok ? '' : 'frozen independentExpectation disagrees with the oracle')
    }
  } catch (e) {
    check('baseline.oracle', false, e.message)
    return { passed: false, checks }
  }

  if (baseline.expectsThicknessTerm === true) {
    // Removing the (t/n) term must change EFL by more than the acceptance tolerance.
    const thinPhi = oracle.phi1_per_mm + oracle.phi2_per_mm
    if (!(Math.abs(thinPhi) > 1e-15)) check('baseline.discriminates_thickness', false, 'no power')
    else {
      const thinEfl = 1 / thinPhi
      const delta = Math.abs(thinEfl - oracle.efl_mm)
      check('baseline.discriminates_thickness', delta > baseline.tolerance.eflAbsMm, `thin_efl_mm=${thinEfl} delta_mm=${delta}`)
    }
  }

  if (!isObj(result)) { check('result.object', false, 'result is not a JSON object'); return finish() }
  check('business.ok', result.ok === true, `ok=${String(result.ok)}`)
  check('business.op', result.op === 'first_order', `op=${String(result.op)}`)
  check('schema', result.schema === 'zemax-first-order-v2', `schema=${String(result.schema)}`)
  check('units', result.lens_units === 'Millimeters' && result.length_unit === 'mm' && result.wavelength_unit === 'um'
    && baseline.units.length === 'mm' && baseline.units.wavelength === 'um',
  `lens_units=${String(result.lens_units)} length=${String(result.length_unit)} wavelength=${String(result.wavelength_unit)}`)
  check('design_wavelength_um', close(result.design_wavelength_um, baseline.designWavelengthUm, 1e-12), `got=${String(result.design_wavelength_um)} want=${baseline.designWavelengthUm}`)
  check('glass', result.glass === baseline.glass && Array.isArray(result.materials) && result.materials.includes(baseline.glass), `glass=${String(result.glass)}`)
  check('lens_sha256.receipt', result.lens_sha256 === baseline.lens.sha256, `got=${String(result.lens_sha256)}`)
  if (typeof options.lens === 'string' && options.lens !== '') {
    try {
      const actual = sha256File(options.lens)
      check('lens_sha256.source_unchanged', actual === baseline.lens.sha256, `actual=${actual}`)
    } catch (e) { check('lens_sha256.source_unchanged', false, e.message) }
  } else {
    check('lens_sha256.source_unchanged', false, '--lens is required to prove the source file was not written')
  }

  // Surface order/roles/row values must match the frozen table exactly enough
  // to reject swapped rows, missing rows or a mislabeled front/back pair.
  const gotSurfaces = result.surfaces
  const shapeOk = Array.isArray(gotSurfaces) && gotSurfaces.length === baseline.surfaceOrder.length && result.surface_count === baseline.surfaceCount
  check('surfaces.count', shapeOk, `got=${Array.isArray(gotSurfaces) ? gotSurfaces.length : 'not-array'} surface_count=${String(result.surface_count)} want=${baseline.surfaceCount}`)
  if (shapeOk) {
    for (const want of baseline.surfaceOrder) {
      const got = gotSurfaces[want.index]
      const ok = isObj(got) && got.index === want.index && got.role === want.role && got.is_plane === want.isPlane
        && close(got.radius_mm, want.radiusMm) && close(got.thickness_mm, want.thicknessMm) && got.material === want.material
      check(`surface[${want.index}]`, ok, ok ? `${want.role}` : `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`)
    }
  }
  const rx = result.prescription
  check('prescription', isObj(rx) && rx.front_index === baseline.frontIndex && rx.back_index === baseline.backIndex
    && rx.glass === baseline.glass && rx.glass_thickness_mm === baseline.thicknessMm
    && close(rx.front_radius_mm, baseline.radii.frontMm) && close(rx.back_radius_mm, baseline.radii.backMm)
    && rx.front_is_plane === baseline.frontIsPlane && rx.back_is_plane === baseline.backIsPlane,
  `got=${JSON.stringify(rx)}`)
  check('entrance_pupil', result.entrance_pupil_diameter_mm === baseline.entrancePupilDiameterMm
    && isObj(result.entrance_pupil) && result.entrance_pupil.aperture_type === 'EntrancePupilDiameter'
    && result.entrance_pupil.diameter_mm === baseline.entrancePupilDiameterMm,
  `got=${String(result.entrance_pupil_diameter_mm)} want=${baseline.entrancePupilDiameterMm}`)

  const efl = result.efl_mm
  const bfl = result.bfl_mm
  const fno = result.paraxial_working_f_number
  check('first_order.numbers', num(efl) && num(bfl) && num(fno), `efl=${String(efl)} bfl=${String(bfl)} fno=${String(fno)}`)
  if (num(efl)) check('efl.abs_error', Math.abs(efl - oracle.efl_mm) < baseline.tolerance.eflAbsMm, `abs_diff_mm=${Math.abs(efl - oracle.efl_mm)} tolerance=${baseline.tolerance.eflAbsMm}`)
  if (num(bfl)) check('bfl.abs_error', Math.abs(bfl - oracle.bfl_mm) < baseline.tolerance.bflAbsMm, `abs_diff_mm=${Math.abs(bfl - oracle.bfl_mm)} tolerance=${baseline.tolerance.bflAbsMm}`)
  if (num(fno)) check('paraxial_working_f_number.abs_error', Math.abs(fno - oracle.paraxial_working_f_number) < baseline.tolerance.paraxialFNumberAbs, `abs_diff=${Math.abs(fno - oracle.paraxial_working_f_number)} tolerance=${baseline.tolerance.paraxialFNumberAbs}`)
  check('oracle.receipt_consistency', isObj(result.oracle) && close(result.oracle.efl_mm, oracle.efl_mm, 1e-9)
    && close(result.oracle.bfl_mm, oracle.bfl_mm, 1e-9) && close(result.oracle.n, oracle.n, 1e-9)
    && close(result.oracle.paraxial_working_f_number, oracle.paraxial_working_f_number, 1e-9),
  'receipt oracle block must equal the frozen prescription oracle')
  const self = result.first_order_check
  const selfDiff = num(efl) ? Math.abs(efl - oracle.efl_mm) : NaN
  check('receipt.passed_self_check', isObj(self) && self.passed === true && close(self.efl_abs_diff_mm, selfDiff, 1e-6)
    && self.tolerance_mm === baseline.tolerance.eflAbsMm,
  `received=${JSON.stringify(self)} recomputed_efl_abs_diff_mm=${selfDiff}`)

  return finish()

  function finish() {
    const passed = checks.every((c) => c.ok)
    const summary = {
      efl_abs_diff_mm: num(result?.efl_mm) ? Math.abs(result.efl_mm - oracle.efl_mm) : null,
      bfl_abs_diff_mm: num(result?.bfl_mm) ? Math.abs(result.bfl_mm - oracle.bfl_mm) : null,
      paraxial_working_f_number_abs_diff: num(result?.paraxial_working_f_number) ? Math.abs(result.paraxial_working_f_number - oracle.paraxial_working_f_number) : null,
      oracle,
      tolerance: baseline.tolerance,
    }
    return { passed, checks, summary }
  }
}

function argValue(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit === undefined ? undefined : hit.slice(name.length + 3)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const baselinePath = argValue('baseline'), resultPath = argValue('result'), lensPath = argValue('lens')
  if (!baselinePath || !resultPath || !lensPath) {
    console.error('usage: node scripts/zemax/verify-first-order.mjs --baseline=<frozen.json> --result=<receipt.json> --lens=<source.zmx>')
    process.exit(2)
  }
  let out
  try {
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
    const result = JSON.parse(readFileSync(resultPath, 'utf8'))
    out = verifyFirstOrder(baseline, result, { lens: lensPath })
  } catch (e) {
    out = { passed: false, checks: [{ id: 'input.read', ok: false, detail: e instanceof Error ? e.message : String(e) }] }
  }
  console.log(JSON.stringify(out, null, 2))
  process.exit(out.passed ? 0 : 1)
}
