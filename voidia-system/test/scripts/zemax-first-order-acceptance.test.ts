/** R3 · thick-lens arithmetic oracle and frozen-baseline acceptance verifier. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTmp } from '../support/tmp.ts'
import { computeFirstOrderOracle, type ZemaxFirstOrderOracle } from '../../src/runtime/native/zemax-first-order-oracle.ts'
import { verifyFirstOrder } from '../../scripts/zemax/verify-first-order.mjs'

const BASELINE_PATH = new URL('../../bench/zemax/b1-2-singlet.baseline.json', import.meta.url)
const BASELINE = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, any>

function oracleFor(b: Record<string, any>): ZemaxFirstOrderOracle {
  return computeFirstOrderOracle({
    wavelengthUm: b.designWavelengthUm, glass: b.glass, radiusFrontMm: b.radii.frontMm, radiusBackMm: b.radii.backMm,
    thicknessMm: b.thicknessMm, entrancePupilDiameterMm: b.entrancePupilDiameterMm,
  })
}

function validReceipt(b: Record<string, any>): Record<string, any> {
  const oracle = oracleFor(b)
  const efl = oracle.efl_mm + 1.4e-14
  const fno = oracle.paraxial_working_f_number - 7e-15
  return {
    ok: true, op: 'first_order', schema: 'zemax-first-order-v2',
    lens_name: '45274 PCX', lens_sha256: b.lens.sha256, lens_units: 'Millimeters', length_unit: 'mm', wavelength_unit: 'um',
    design_wavelength_um: b.designWavelengthUm, design_wavelength_index: 1, wavelength_count: 1,
    wavelengths: [{ index: 1, um: b.designWavelengthUm, weight: 1 }],
    glass: b.glass, materials: [b.glass], surface_count: b.surfaceCount, lde_rows: b.surfaceCount,
    surfaces: b.surfaceOrder.map((r: Record<string, any>) => ({
      index: r.index, role: r.role, radius_mm: r.radiusMm, is_plane: r.isPlane, thickness_mm: r.thicknessMm,
      material: r.material, semi_diameter_mm: 0,
    })),
    prescription: {
      front_index: b.frontIndex, back_index: b.backIndex, front_radius_mm: b.radii.frontMm, back_radius_mm: b.radii.backMm,
      front_is_plane: b.frontIsPlane, back_is_plane: b.backIsPlane, glass_thickness_mm: b.thicknessMm, glass: b.glass,
    },
    entrance_pupil: { aperture_type: 'EntrancePupilDiameter', aperture_value: b.entrancePupilDiameterMm, diameter_mm: b.entrancePupilDiameterMm },
    entrance_pupil_diameter_mm: b.entrancePupilDiameterMm,
    efl_mm: efl, paraxial_working_f_number: fno, real_working_f_number: 8.323832222190314,
    paraxial_image_height_mm: 0, paraxial_magnification: 0,
    surface_1_radius_mm: b.radii.frontMm, surface_2_radius_mm: b.radii.backMm, surface_2_is_plane: b.backIsPlane,
    glass_thickness_mm: b.thicknessMm, aperture_type: 'EntrancePupilDiameter', aperture_value: b.entrancePupilDiameterMm,
    bfl_mm: oracle.bfl_mm,
    oracle: {
      n: oracle.n, phi1_per_mm: oracle.phi1_per_mm, phi2_per_mm: oracle.phi2_per_mm, phi_total_per_mm: oracle.phi_total_per_mm,
      efl_mm: oracle.efl_mm, bfl_mm: oracle.bfl_mm, paraxial_working_f_number: oracle.paraxial_working_f_number,
    },
    first_order_check: {
      tolerance_mm: b.tolerance.eflAbsMm,
      efl_abs_diff_mm: Math.abs(efl - oracle.efl_mm),
      paraxial_working_f_number_abs_diff: Math.abs(fno - oracle.paraxial_working_f_number),
      passed: true,
    },
  }
}

test('R3-T4 厚透镜 oracle：N-BK7 实样与公式一致，biconvex 新例必须能区分厚度项', () => {
  const sample = oracleFor(BASELINE)
  assert.ok(Math.abs(sample.n - 1.5150823520020043) < 1e-12, `n=${sample.n}`)
  assert.ok(Math.abs(sample.efl_mm - 100.33347055889601) < 1e-9, `efl=${sample.efl_mm}`)
  assert.ok(Math.abs(sample.bfl_mm - 98.6833952367879) < 1e-9, `bfl=${sample.bfl_mm}`)
  assert.ok(Math.abs(sample.paraxial_working_f_number - 8.361122546574668) < 1e-12)
  assert.equal(sample.phi2_per_mm, 0, 'back plane must have zero power')

  const thick = computeFirstOrderOracle({
    wavelengthUm: 0.5876, glass: 'N-BK7', radiusFrontMm: 40, radiusBackMm: -80,
    thicknessMm: 6, entrancePupilDiameterMm: 10,
  })
  const thinEfl = 1 / (thick.phi1_per_mm + thick.phi2_per_mm)
  assert.ok(Math.abs(thinEfl - thick.efl_mm) > 0.01, `去掉厚度项应超出容差: thin=${thinEfl} efl=${thick.efl_mm}`)
  assert.ok(thick.bfl_mm < thick.efl_mm, 'positive thick lens BFL is shorter than EFL')
  assert.ok(thick.efl_mm > 0 && thick.bfl_mm > 0)
  assert.throws(() => computeFirstOrderOracle({
    wavelengthUm: 0.633, glass: 'N-SF11', radiusFrontMm: 51.68, radiusBackMm: null, thicknessMm: 2.5, entrancePupilDiameterMm: 12,
  }), /unsupported glass/)
  assert.throws(() => computeFirstOrderOracle({
    wavelengthUm: 0.633, glass: 'N-BK7', radiusFrontMm: null, radiusBackMm: null, thicknessMm: 2.5, entrancePupilDiameterMm: 12,
  }), /at least one surface/)
  assert.throws(() => computeFirstOrderOracle({
    wavelengthUm: 0.633, glass: 'N-BK7', radiusFrontMm: 51.68, radiusBackMm: null, thicknessMm: 0, entrancePupilDiameterMm: 12,
  }), /thicknessMm must be positive/)
})

test('R3-T5 验收器读冻结基准自算误差，合法样例通过，伪造/错置/错单位/缺内容/ok=false/写回均失败', () => {
  const t = makeTmp('voidia-zemax-r3-verify-')
  try {
    const lens = join(t.dir, 'lens.zmx')
    writeFileSync(lens, 'FROZEN-LENS-BYTES', 'utf8')
    const baseline = JSON.parse(JSON.stringify(BASELINE)) as Record<string, any>
    baseline.lens.sha256 = createHash('sha256').update(readFileSync(lens)).digest('hex')
    const receipt = validReceipt(baseline)
    const ok = verifyFirstOrder(baseline, receipt, { lens })
    assert.equal(ok.passed, true, JSON.stringify(ok.checks.filter((c: any) => !c.ok)))
    assert.ok(ok.summary !== undefined)
    assert.ok((ok.summary.efl_abs_diff_mm ?? Infinity) < 0.01 && (ok.summary.bfl_abs_diff_mm ?? Infinity) < 0.01 && (ok.summary.paraxial_working_f_number_abs_diff ?? Infinity) < 0.01)

    const cases: Array<[string, (r: Record<string, any>) => void, string]> = [
      ['错置字段：把 F# 放进 EFL', (r) => { r.efl_mm = 8.361122546574661; r.paraxial_working_f_number = 100.33347055889594 }, 'efl.abs_error'],
      ['错面序：前后表面对调', (r) => { const a = r.surfaces[2]; r.surfaces[2] = r.surfaces[3]; r.surfaces[3] = a }, 'surface[2]'],
      ['错误单位：把 mm 写成 inch', (r) => { r.length_unit = 'in'; r.lens_units = 'Inches' }, 'units'],
      ['缺内容：efl_mm 缺失', (r) => { delete r.efl_mm }, 'first_order.numbers'],
      ['缺内容：surface 行缺失', (r) => { r.surfaces.pop(); r.surface_count = r.surfaces.length }, 'surfaces.count'],
      ['业务 ok=false', (r) => { r.ok = false }, 'business.ok'],
      ['伪造 oracle 块', (r) => { r.oracle.bfl_mm = 1 }, 'oracle.receipt_consistency'],
      ['伪造自报通过但数值不达标', (r) => { r.efl_mm = 101 }, 'efl.abs_error'],
      ['自报 passed=false', (r) => { r.first_order_check.passed = false }, 'receipt.passed_self_check'],
      ['缺 BFL', (r) => { delete r.bfl_mm }, 'first_order.numbers'],
    ]
    for (const [label, mutate, expectedCheck] of cases) {
      const bad = JSON.parse(JSON.stringify(receipt))
      mutate(bad)
      const out = verifyFirstOrder(baseline, bad, { lens })
      assert.equal(out.passed, false, label)
      assert.ok(out.checks.some((c: any) => c.id === expectedCheck && !c.ok), `${label}: expected failed check ${expectedCheck}, got ${JSON.stringify(out.checks.filter((c: any) => !c.ok))}`)
    }

    // 写回源文件：same receipt, but the source lens bytes changed after the frozen baseline.
    writeFileSync(lens, 'WRITTEN-BACK', 'utf8')
    const written = verifyFirstOrder(baseline, receipt, { lens })
    assert.equal(written.passed, false, '写回源文件必须失败')
    assert.ok(written.checks.some((c: any) => c.id === 'lens_sha256.source_unchanged' && !c.ok))
    writeFileSync(lens, 'FROZEN-LENS-BYTES', 'utf8')
    assert.equal(verifyFirstOrder(baseline, receipt, { lens }).passed, true)

    // Missing --lens cannot prove the source was untouched.
    assert.equal(verifyFirstOrder(baseline, receipt, {}).passed, false)

    // Baseline with a thickness term claim must reject a lens where dropping the term stays within tolerance.
    const claiming = JSON.parse(JSON.stringify(baseline)) as Record<string, any>
    claiming.expectsThicknessTerm = true
    const thinReceipt = validReceipt(claiming)
    const discriminates = verifyFirstOrder(claiming, thinReceipt, { lens })
    assert.equal(discriminates.checks.find((c: any) => c.id === 'baseline.discriminates_thickness')!.ok, false, '原平凸样例去掉厚度项 EFL 不变，必须无法充当厚度项判据')
  } finally { t.cleanup() }
})
