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

LON_MIN, LAT_MIN, LON_MAX, LAT_MAX = 106.632, 10.725, 106.766, 10.830


def pseudo_random(seed: int) -> float:
    value = math.sin(seed * 12.9898 + 78.233) * 43758.5453
    return value - math.floor(value)


def point_to_segment_dist_sq(px: float, pz: float, ax: float, az: float, bx: float, bz: float) -> float:
    dx = bx - ax
    dz = bz - az
    len_sq = dx * dx + dz * dz
    t = max(0.0, min(1.0, ((px - ax) * dx + (pz - az) * dz) / len_sq)) if len_sq > 1e-9 else 0.0
    cx = ax + t * dx
    cz = az + t * dz
    return (px - cx) * (px - cx) + (pz - cz) * (pz - cz)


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
                if abs(center_x) > 780.0 or abs(center_z) > 780.0:
                    continue
                if is_in_existing_water(center_x, center_z):
                    continue
                land_zones.append({"xz": flat_xz, "k": zone_kind})
                zone_counts[zone_kind] += 1

    # Supplement waterPolys with Overture park ponds, lakes, and outer canals/tributaries
    print("Downloading Overture water...")
    water_table = core.record_batch_reader("water", bbox).read_all()
    water_rows = water_table.to_pydict()
    water_subtypes = water_rows.get("subtype", [None] * water_table.num_rows)
    water_geoms = water_rows["geometry"]
    added_lakes = 0
    merged_water = list(existing_water)
    for row_index in range(water_table.num_rows):
        subtype = str(water_subtypes[row_index] or "").lower()
        if subtype not in ("pond", "lake", "reservoir", "water", "river", "canal", "stream"):
            continue
        for poly in extract_polygons(water_geoms[row_index]):
            parsed = simplify_ring_to_world(poly, tolerance_deg=0.000022, max_vertices=28)
            if parsed is None:
                continue
            flat_xz, area_sqm, (center_x, center_z) = parsed
            if area_sqm < 260.0 or area_sqm > 2_500_000.0:
                continue
            if abs(center_x) > 780.0 or abs(center_z) > 780.0:
                continue
            if is_in_existing_water(center_x, center_z):
                continue
            merged_water.append(flat_xz)
            added_lakes += 1

    # Rebuild treePoints across all green landZones (k == 0) + arterial boulevards with strict 1.5 water clearance
    merged_water_boxes = []
    for polygon in merged_water:
        xs = polygon[0::2]
        zs = polygon[1::2]
        if xs and zs:
            merged_water_boxes.append((min(xs), max(xs), min(zs), max(zs), polygon))

    clearance = 1.5
    clearance_sq = clearance * clearance

    def is_near_water(px: float, pz: float) -> bool:
        for min_x, max_x, min_z, max_z, polygon in merged_water_boxes:
            if px < min_x - clearance or px > max_x + clearance or pz < min_z - clearance or pz > max_z + clearance:
                continue
            if point_in_polygon_xz(px, pz, polygon):
                return True
            vertex_count = len(polygon) // 2
            previous_idx = vertex_count - 1
            for current_idx in range(vertex_count):
                if point_to_segment_dist_sq(
                    px,
                    pz,
                    polygon[previous_idx * 2],
                    polygon[previous_idx * 2 + 1],
                    polygon[current_idx * 2],
                    polygon[current_idx * 2 + 1],
                ) < clearance_sq:
                    return True
                previous_idx = current_idx
        return False

    tree_points: list[float] = []
    seed = 202
    for zone in land_zones:
        if zone["k"] != 0 or len(tree_points) >= 2600 * 3:
            continue
        poly_xz = zone["xz"]
        xs = poly_xz[0::2]
        zs = poly_xz[1::2]
        min_x, max_x = min(xs), max(xs)
        min_z, max_z = min(zs), max(zs)
        span_x = max_x - min_x
        span_z = max_z - min_z
        target_trees = min(90, max(3, int(round((span_x * span_z) / 14.0))))
        placed = 0
        tries = target_trees * 4
        while placed < target_trees and tries > 0 and len(tree_points) < 2600 * 3:
            tries -= 1
            seed += 1
            rx = min_x + pseudo_random(seed) * span_x
            seed += 1
            rz = min_z + pseudo_random(seed) * span_z
            if point_in_polygon_xz(rx, rz, poly_xz) and not is_near_water(rx, rz):
                seed += 1
                scale = 0.75 + pseudo_random(seed) * 0.65
                tree_points.extend([round1(rx), round1(rz), round1(scale)])
                placed += 1

    existing_roads = city_data.get("roads", [])
    for road_index in range(0, len(existing_roads), 7):
        if len(tree_points) >= 3200 * 3:
            break
        road = existing_roads[road_index]
        if road.get("bridge") or road.get("kind") not in ("trunk", "primary"):
            continue
        road_xz = road.get("xz", [])
        if len(road_xz) < 4:
            continue
        ax, az, bx, bz = road_xz[0], road_xz[1], road_xz[2], road_xz[3]
        dx, dz = bx - ax, bz - az
        seg_len = math.hypot(dx, dz)
        if seg_len < 3.0:
            continue
        side = 1.0 if road_index % 2 == 0 else -1.0
        tx = ax + dx * 0.5 + (-dz / seg_len) * 1.25 * side
        tz = az + dz * 0.5 + (dx / seg_len) * 1.25 * side
        if is_near_water(tx, tz):
            continue
        seed += 1
        tree_points.extend([round1(tx), round1(tz), round1(0.8 + pseudo_random(seed) * 0.35)])

    city_data["landZones"] = land_zones
    city_data["landZoneCount"] = len(land_zones)
    city_data["waterPolys"] = merged_water
    city_data["waterPolyCount"] = len(merged_water)
    city_data["treePoints"] = tree_points
    city_data["treeCount"] = len(tree_points) // 3

    encoded = json.dumps(city_data, separators=(",", ":"))
    city_path.write_text(encoded, encoding="utf-8")
    size_mb = len(encoded.encode("utf-8")) / (1024 * 1024)
    print(
        f"Updated saigon-city.json: {size_mb:.2f} MB | landZones={len(land_zones)} {zone_counts} | "
        f"waterPolys={len(merged_water)} (+{added_lakes} Overture water) | trees={len(tree_points) // 3}"
    )


if __name__ == "__main__":
    main()
