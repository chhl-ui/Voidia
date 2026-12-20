# Trusted, fixed structured probe executed inside the VOIDIA-owned Zemax daemon.
# It accepts no path or argument supplied by the model. The only input is the
# already-opened snapshot selected by the host broker. Row indexes are ZOS's
# 0-based LDE rows; everything ambiguous or unsupported raises here instead of
# guessing in the model-facing layer.
import math

SCHEMA = "zemax-first-order-v2"


class ProbeError(RuntimeError):
    pass


def _finite(value, field):
    try:
        f = float(value)
    except Exception:
        raise ProbeError("%s is not numeric" % field)
    if not math.isfinite(f):
        raise ProbeError("%s is not finite" % field)
    return f


def _optional_number(value):
    try:
        f = float(value)
    except Exception:
        return None
    return f if math.isfinite(f) else None


def _radius(value):
    """Return (radius_mm, is_plane). ZOS uses infinity (or 0) for a plane."""
    try:
        f = float(value)
    except Exception:
        raise ProbeError("radius is not numeric")
    if not math.isfinite(f) or abs(f) < 1e-15:
        return None, True
    return f, False


def _thickness(value):
    try:
        f = float(value)
    except Exception:
        raise ProbeError("thickness is not numeric")
    return f if math.isfinite(f) else None


sd = system.system.SystemData
units = str(sd.Units.LensUnits)
if units != "Millimeters":
    raise ProbeError("unsupported lens length units %r (expected Millimeters)" % units)

lde = system.lde.lde
summary = system.get_lde_summary(max_rows=1000)
if summary.get("truncated"):
    raise ProbeError("LDE has more rows than the structured probe accepts")
total_rows = int(summary["total_rows"])
rows_raw = list(summary.get("surfaces") or [])
if total_rows < 4 or len(rows_raw) != total_rows:
    raise ProbeError("incomplete LDE summary: total_rows=%s rows=%s" % (total_rows, len(rows_raw)))
for expected, row in enumerate(rows_raw):
    if int(row.get("row", -1)) != expected:
        raise ProbeError("LDE row order mismatch at position %d (got %r)" % (expected, row.get("row")))

# A self-contained single-element sample: exactly one glass row, its next row
# is the back surface. All other interior rows are object/dummy spacers.
glass_rows = [int(r["row"]) for r in rows_raw if str(r.get("glass") or "").strip().upper() not in ("", "AIR")]
if len(glass_rows) != 1:
    raise ProbeError("expected exactly one glass element, found %d glass rows" % len(glass_rows))
front_index = glass_rows[0]
back_index = front_index + 1
if front_index < 1 or back_index > total_rows - 2:
    raise ProbeError("glass surface is outside the object/image row range")

surfaces = []
for row in rows_raw:
    index = int(row["row"])
    radius_mm, is_plane = _radius(row.get("radius"))
    material = str(row.get("glass") or "")
    if index == 0:
        role = "object"
    elif index == total_rows - 1:
        role = "image"
    elif index == front_index:
        role = "lens_front"
    elif index == back_index:
        role = "lens_back"
    else:
        role = "dummy"
    surfaces.append({
        "index": index,
        "role": role,
        "radius_mm": radius_mm,
        "is_plane": is_plane,
        "thickness_mm": _thickness(row.get("thickness")),
        "material": material,
        "semi_diameter_mm": _optional_number(row.get("semi_diameter")),
    })

front = surfaces[front_index]
back = surfaces[back_index]
glass = str(front["material"]).strip()
if glass == "" or glass.upper() == "AIR":
    raise ProbeError("front surface has no glass material")
thickness_mm = _finite(front["thickness_mm"], "glass thickness")
if thickness_mm <= 0:
    raise ProbeError("glass thickness must be positive")

waves = sd.Wavelengths
n_waves = int(waves.NumberOfWavelengths)
if n_waves < 1:
    raise ProbeError("no wavelengths in system")
wavelengths = []
for i in range(1, n_waves + 1):
    w = waves.GetWavelength(i)
    wavelengths.append({"index": i, "um": _finite(w.Wavelength, "wavelength %d" % i), "weight": _optional_number(getattr(w, "Weight", None))})
design_wavelength_um = wavelengths[0]["um"]

ap = sd.Aperture
aperture_type = str(ap.ApertureType)
aperture_value = _finite(ap.ApertureValue, "aperture value")
if aperture_type != "EntrancePupilDiameter":
    raise ProbeError("unsupported aperture type %r (expected EntrancePupilDiameter)" % aperture_type)
entrance_pupil_diameter_mm = aperture_value
if entrance_pupil_diameter_mm <= 0:
    raise ProbeError("entrance pupil diameter must be positive")

raw_first_order = list(lde.GetFirstOrderData())
if len(raw_first_order) < 5:
    raise ProbeError("GetFirstOrderData returned %d values (expected 5)" % len(raw_first_order))
efl_mm = _finite(raw_first_order[0], "first-order EFL")
paraxial_fno = _finite(raw_first_order[1], "paraxial working F/#")
real_fno = _finite(raw_first_order[2], "real working F/#")
image_height_mm = _finite(raw_first_order[3], "paraxial image height")
magnification = _finite(raw_first_order[4], "paraxial magnification")

result = {
    "schema": SCHEMA,
    "lens_name": str(system.system_name).strip(),
    "lens_units": units,
    "length_unit": "mm",
    "wavelength_unit": "um",
    "design_wavelength_um": design_wavelength_um,
    "design_wavelength_index": 1,
    "wavelength_count": n_waves,
    "wavelengths": wavelengths,
    "glass": glass,
    "materials": [glass],
    "surface_count": total_rows,
    "lde_rows": total_rows,
    "surfaces": surfaces,
    "prescription": {
        "front_index": front_index,
        "back_index": back_index,
        "front_radius_mm": front["radius_mm"],
        "back_radius_mm": back["radius_mm"],
        "front_is_plane": front["is_plane"],
        "back_is_plane": back["is_plane"],
        "glass_thickness_mm": thickness_mm,
        "glass": glass,
    },
    "entrance_pupil": {
        "aperture_type": aperture_type,
        "aperture_value": aperture_value,
        "diameter_mm": entrance_pupil_diameter_mm,
    },
    "entrance_pupil_diameter_mm": entrance_pupil_diameter_mm,
    "first_order": {
        "efl_mm": efl_mm,
        "paraxial_working_f_number": paraxial_fno,
        "real_working_f_number": real_fno,
        "paraxial_image_height_mm": image_height_mm,
        "paraxial_magnification": magnification,
    },
    # Legacy flat keys kept for existing callers (same meaning as before).
    "surface_1_radius_mm": front["radius_mm"],
    "surface_2_radius_mm": back["radius_mm"],
    "surface_2_is_plane": back["is_plane"],
    "glass_thickness_mm": thickness_mm,
    "efl_mm": efl_mm,
    "paraxial_working_f_number": paraxial_fno,
    "real_working_f_number": real_fno,
    "paraxial_image_height_mm": image_height_mm,
    "paraxial_magnification": magnification,
    "aperture_type": aperture_type,
    "aperture_value": aperture_value,
}

# Touch lde only through the supported read call: GetFirstOrderData() is the
# only answer source for the ZOS side. The pure arithmetic oracle (host side)
# never sees these fields.
result = result
