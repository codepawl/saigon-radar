"""Bake Overture Maps theme=base (land_use, land_cover, park lakes/ponds) into public/data/saigon-city.json."""

import json
import math
from pathlib import Path

from overturemaps import core
from shapely import from_wkb
from shapely.geometry import MultiPolygon, Polygon

ORIGIN_LAT = 10.7769
ORIGIN_LNG = 106.7009
METERS_PER_UNIT = 10.0
EARTH_RADIUS_M = 6378137.0
DEG_TO_RAD = math.pi / 180.0
COS_ORIGIN = math.cos(ORIGIN_LAT * DEG_TO_RAD)

LON_MIN, LAT_MIN, LON_MAX, LAT_MAX = 106.650, 10.740, 106.748, 10.816


def lng_lat_to_world(longitude: float, latitude: float) -> tuple[float, float]:
    east_meters = (longitude - ORIGIN_LNG) * DEG_TO_RAD * EARTH_RADIUS_M * COS_ORIGIN
    north_meters = (latitude - ORIGIN_LAT) * DEG_TO_RAD * EARTH_RADIUS_M
    return east_meters / METERS_PER_UNIT, -north_meters / METERS_PER_UNIT


def round1(value: float) -> float:
    return round(value, 1)


def polygon_area_sqm(points_world: list[tuple[float, float]]) -> float:
    area_world = 0.0
    count = len(points_world)
    for index in range(count):
        ax, az = points_world[index]
        bx, bz = points_world[(index + 1) % count]
        area_world += ax * bz - bx * az
    return abs(area_world) * 0.5 * METERS_PER_UNIT * METERS_PER_UNIT


def point_in_polygon_xz(px: float, pz: float, flat_xz: list[float]) -> bool:
    vertex_count = len(flat_xz) // 2
    inside = False
    previous = vertex_count - 1
    for current in range(vertex_count):
        xi, zi = flat_xz[current * 2], flat_xz[current * 2 + 1]
        xj, zj = flat_xz[previous * 2], flat_xz[previous * 2 + 1]
        if ((zi > pz) != (zj > pz)) and (px < (xj - xi) * (pz - zi) / (zj - zi + 1e-9) + xi):
            inside = not inside
        previous = current
    return inside


def extract_polygons(wkb_bytes: bytes) -> list[Polygon]:
    geom = from_wkb(wkb_bytes)
    if geom.is_empty:
        return []
    if isinstance(geom, Polygon):
        return [geom]
    if isinstance(geom, MultiPolygon):
        return [poly for poly in geom.geoms if not poly.is_empty]
    return []


def classify_land_zone(subtype: str | None, land_class: str | None) -> int | None:
    text = f"{subtype or ''} {land_class or ''}".lower()
    if any(
        token in text
        for token in (
            "park",
            "recreation",
            "forest",
            "shrub",
            "grass",
            "garden",
            "golf",
            "meadow",
            "wood",
            "crop",
            "wetland",
            "zoo",
            "pitch",
        )
    ):
        return 0  # Botanical parks & greenery
    if any(token in text for token in ("pedestrian", "plaza", "square", "promenade")):
        return 1  # Civic plazas & walking streets
    if any(
        token in text
        for token in ("education", "school", "university", "college", "hospital", "medical", "civic", "religious", "managed", "stadium")
    ):
        return 2  # Campuses, hospitals & institutional grounds
    if any(token in text for token in ("construction", "barren", "brownfield", "sand", "landfill")):
        return 4  # Open sand-clay lots (Thu Thiem etc.)
    if any(token in text for token in ("residential", "developed", "commercial", "retail", "industrial", "urban", "military")):
        return 3  # Urban block pads
    return None


def simplify_ring_to_world(poly: Polygon, tolerance_deg: float = 0.000025, max_vertices: int = 32) -> tuple[list[float], float, tuple[float, float]] | None:
    simplified = poly.simplify(tolerance_deg, preserve_topology=True)
    if simplified.is_empty or not isinstance(simplified, Polygon):
        simplified = poly
    coords = list(simplified.exterior.coords)[:-1]
    if len(coords) < 3:
        return None
    if len(coords) > max_vertices:
        step = len(coords) / float(max_vertices)
        coords = [coords[int(index * step)] for index in range(max_vertices)]

    world_pts = [lng_lat_to_world(float(lon), float(lat)) for lon, lat in coords]
    area_sqm = polygon_area_sqm(world_pts)
    center_x = sum(pt[0] for pt in world_pts) / len(world_pts)
    center_z = sum(pt[1] for pt in world_pts) / len(world_pts)
    flat_xz: list[float] = []
    for wx, wz in world_pts:
        flat_xz.append(round1(wx))
        flat_xz.append(round1(wz))
    return flat_xz, area_sqm, (center_x, center_z)


def main() -> None:
    city_path = Path("public/data/saigon-city.json")
    city_data = json.loads(city_path.read_text(encoding="utf-8"))
    bbox = (LON_MIN, LAT_MIN, LON_MAX, LAT_MAX)

    existing_water = city_data.get("waterPolys", [])
    water_boxes = []
    for polygon in existing_water:
        xs = polygon[0::2]
        zs = polygon[1::2]
        if xs and zs:
            water_boxes.append((min(xs), max(xs), min(zs), max(zs), polygon))

    def is_in_existing_water(px: float, pz: float) -> bool:
        for min_x, max_x, min_z, max_z, polygon in water_boxes:
            if min_x <= px <= max_x and min_z <= pz <= max_z and point_in_polygon_xz(px, pz, polygon):
                return True
        return False

    land_zones: list[dict] = []
    zone_counts = {0: 0, 1: 0, 2: 0, 3: 0, 4: 0}

    for layer_type in ("land_use", "land_cover"):
        print(f"Downloading Overture {layer_type}...")
        table = core.record_batch_reader(layer_type, bbox).read_all()
        rows = table.to_pydict()
        subtypes = rows.get("subtype", [None] * table.num_rows)
        classes = rows.get("class", [None] * table.num_rows)
        geometries = rows["geometry"]
        for row_index in range(table.num_rows):
            zone_kind = classify_land_zone(subtypes[row_index], classes[row_index])
            if zone_kind is None:
                continue
            for poly in extract_polygons(geometries[row_index]):
                parsed = simplify_ring_to_world(poly, tolerance_deg=0.000022, max_vertices=32)
                if parsed is None:
                    continue
                flat_xz, area_sqm, (center_x, center_z) = parsed
                min_area = 120.0 if zone_kind in (0, 1) else 320.0
                if area_sqm < min_area or area_sqm > 4_000_000.0:
                    continue
                if abs(center_x) > 540.0 or abs(center_z) > 540.0:
                    continue
                if is_in_existing_water(center_x, center_z):
                    continue
                land_zones.append({"xz": flat_xz, "k": zone_kind})
                zone_counts[zone_kind] += 1

    # Supplement waterPolys with Overture park ponds, lakes, and basins not overlapping existing river polygons
    print("Downloading Overture water...")
    water_table = core.record_batch_reader("water", bbox).read_all()
    water_rows = water_table.to_pydict()
    water_subtypes = water_rows.get("subtype", [None] * water_table.num_rows)
    water_geoms = water_rows["geometry"]
    added_lakes = 0
    merged_water = list(existing_water)
    for row_index in range(water_table.num_rows):
        subtype = str(water_subtypes[row_index] or "").lower()
        if subtype not in ("pond", "lake", "reservoir", "water"):
            continue
        for poly in extract_polygons(water_geoms[row_index]):
            parsed = simplify_ring_to_world(poly, tolerance_deg=0.000022, max_vertices=28)
            if parsed is None:
                continue
            flat_xz, area_sqm, (center_x, center_z) = parsed
            if area_sqm < 260.0 or area_sqm > 800_000.0:
                continue
            if abs(center_x) > 540.0 or abs(center_z) > 540.0:
                continue
            if is_in_existing_water(center_x, center_z):
                continue
            merged_water.append(flat_xz)
            added_lakes += 1

    city_data["landZones"] = land_zones
    city_data["landZoneCount"] = len(land_zones)
    city_data["waterPolys"] = merged_water
    city_data["waterPolyCount"] = len(merged_water)

    encoded = json.dumps(city_data, separators=(",", ":"))
    city_path.write_text(encoded, encoding="utf-8")
    size_mb = len(encoded.encode("utf-8")) / (1024 * 1024)
    print(
        f"Updated saigon-city.json: {size_mb:.2f} MB | landZones={len(land_zones)} {zone_counts} | "
        f"waterPolys={len(merged_water)} (+{added_lakes} Overture lakes/ponds)"
    )


if __name__ == "__main__":
    main()
