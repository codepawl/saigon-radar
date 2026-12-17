"""Bake expanded Mega-TP.HCM regional basemap (Sài Gòn + Thủ Đức + Bình Dương + BR-VT + Cần Giờ + Củ Chi) from Overture Maps."""

import argparse
import json
import math
import sys
from pathlib import Path

from overturemaps import core
from shapely import from_wkb
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Polygon, box
from shapely.ops import linemerge

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ORIGIN_LAT = 10.7769
ORIGIN_LNG = 106.7009
METERS_PER_UNIT = 10.0
EARTH_RADIUS_M = 6378137.0
DEG_TO_RAD = math.pi / 180.0
COS_ORIGIN = math.cos(ORIGIN_LAT * DEG_TO_RAD)

# Expanded Mega-TP.HCM mainland bounds (covers Củ Chi, Bình Dương north to Dầu Tiếng/Bàu Bàng, Cần Giờ, Bà Rịa - Vũng Tàu)
LON_MIN = 106.22
LAT_MIN = 10.22
LON_MAX = 107.62
LAT_MAX = 11.58

CLASS_TO_KIND = {
    "motorway": 0,
    "trunk": 0,
    "primary": 1,
    "secondary": 2,
    "tertiary": 3,
}
SUBURBAN_UNCLASSIFIED_BBOX = (106.50, 10.62, 106.92, 10.95)
CORE_SAIGON_EXCLUSION_BBOX = (106.634, 10.727, 106.764, 10.828)
CORRIDOR_LOCAL_CLASSES = {"residential", "living_street", "pedestrian"}
BUS_CORRIDOR_GRID_DEG = 0.0009


def lng_lat_to_world(longitude: float, latitude: float) -> tuple[float, float]:
    east_meters = (longitude - ORIGIN_LNG) * DEG_TO_RAD * EARTH_RADIUS_M * COS_ORIGIN
    north_meters = (latitude - ORIGIN_LAT) * DEG_TO_RAD * EARTH_RADIUS_M
    return east_meters / METERS_PER_UNIT, -north_meters / METERS_PER_UNIT


def world_to_lng_lat(world_x: float, world_z: float) -> tuple[float, float]:
    east_meters = world_x * METERS_PER_UNIT
    north_meters = -world_z * METERS_PER_UNIT
    longitude = ORIGIN_LNG + east_meters / (DEG_TO_RAD * EARTH_RADIUS_M * COS_ORIGIN)
    latitude = ORIGIN_LAT + north_meters / (DEG_TO_RAD * EARTH_RADIUS_M)
    return longitude, latitude


def build_bus_corridor_grid(ebms_path: Path) -> set[tuple[int, int]]:
    if not ebms_path.exists():
        return set()
    ebms_payload = json.loads(ebms_path.read_text(encoding="utf-8"))
    corridor_cells: set[tuple[int, int]] = set()
    for route in ebms_payload.get("routes", []):
        if route.get("routeNo") in ("SWB1", "MRT1"):
            continue
        for variant in route.get("vars", []):
            flat_xz = variant.get("flatXZ", [])
            for offset in range(0, len(flat_xz) - 3, 2):
                ax, az = float(flat_xz[offset]), float(flat_xz[offset + 1])
                bx, bz = float(flat_xz[offset + 2]), float(flat_xz[offset + 3])
                segment_length = math.hypot(bx - ax, bz - az)
                step_count = max(1, int(math.ceil(segment_length / 10.0)))
                for step_index in range(step_count + 1):
                    fraction = step_index / step_count
                    sample_x = ax + (bx - ax) * fraction
                    sample_z = az + (bz - az) * fraction
                    longitude, latitude = world_to_lng_lat(sample_x, sample_z)
                    cell_lon = math.floor(longitude / BUS_CORRIDOR_GRID_DEG)
                    cell_lat = math.floor(latitude / BUS_CORRIDOR_GRID_DEG)
                    for delta_lon in (-1, 0, 1):
                        for delta_lat in (-1, 0, 1):
                            corridor_cells.add((cell_lon + delta_lon, cell_lat + delta_lat))
    return corridor_cells


def point_in_corridor_grid(
    longitude: float, latitude: float, corridor_cells: set[tuple[int, int]]
) -> bool:
    return (
        math.floor(longitude / BUS_CORRIDOR_GRID_DEG),
        math.floor(latitude / BUS_CORRIDOR_GRID_DEG),
    ) in corridor_cells


def round1(value: float) -> float:
    return round(value, 1)


def coords_to_flat_xz(coords: list[tuple[float, float]]) -> list[float]:
    flat: list[float] = []
    for lon, lat in coords:
        world_x, world_z = lng_lat_to_world(float(lon), float(lat))
        flat.append(round1(world_x))
        flat.append(round1(world_z))
    return flat


def polyline_length_world(flat_xz: list[float]) -> float:
    total = 0.0
    for offset in range(0, len(flat_xz) - 3, 2):
        delta_x = flat_xz[offset + 2] - flat_xz[offset]
        delta_z = flat_xz[offset + 3] - flat_xz[offset + 1]
        total += math.hypot(delta_x, delta_z)
    return total


def polygon_area_sq_world(flat_xz: list[float]) -> float:
    vertex_count = len(flat_xz) // 2
    if vertex_count < 3:
        return 0.0
    area = 0.0
    for index in range(vertex_count):
        ax = flat_xz[index * 2]
        az = flat_xz[index * 2 + 1]
        next_index = (index + 1) % vertex_count
        bx = flat_xz[next_index * 2]
        bz = flat_xz[next_index * 2 + 1]
        area += ax * bz - bx * az
    return abs(area) * 0.5


def iter_polygons(geometry: object) -> list[Polygon]:
    if isinstance(geometry, Polygon):
        return [geometry]
    if isinstance(geometry, MultiPolygon):
        return [poly for poly in geometry.geoms if not poly.is_empty]
    if hasattr(geometry, "geoms"):
        collected: list[Polygon] = []
        for sub_geometry in geometry.geoms:
            if isinstance(sub_geometry, Polygon):
                collected.append(sub_geometry)
            elif isinstance(sub_geometry, MultiPolygon):
                collected.extend(poly for poly in sub_geometry.geoms if not poly.is_empty)
        return collected
    return []


def iter_linestrings(geometry: object) -> list[LineString]:
    if isinstance(geometry, LineString):
        return [geometry]
    if isinstance(geometry, MultiLineString):
        return [line for line in geometry.geoms if not line.is_empty]
    return []


def has_skip_road_flag(flags_rules: list[dict] | None) -> bool:
    if not flags_rules:
        return False
    for rule in flags_rules:
        values = rule.get("values") or []
        if any(flag in ("is_under_construction", "is_abandoned") for flag in values):
            if not rule.get("between"):
                return True
    return False


def main() -> None:
    parser = argparse.ArgumentParser(description="Bake expanded Mega-TP.HCM regional basemap")
    parser.add_argument(
        "--roads-only",
        action="store_true",
        help="Preserve existing waterPolys, waterways, and landZones and rebuild roads only",
    )
    parsed_args = parser.parse_args()

    bbox = (LON_MIN, LAT_MIN, LON_MAX, LAT_MAX)
    clip_box = box(LON_MIN, LAT_MIN, LON_MAX, LAT_MAX)
    output_path = Path("public/data/hcmc-region.json")

    if parsed_args.roads_only and output_path.exists():
        existing_payload = json.loads(output_path.read_text(encoding="utf-8"))
        water_polys = existing_payload.get("waterPolys", [])
        waterways = existing_payload.get("waterways", [])
        land_zones = existing_payload.get("landZones", [])
        print(
            f"Preserving existing waterPolys={len(water_polys)}, waterways={len(waterways)}, landZones={len(land_zones)}",
            flush=True,
        )
    else:
        # 1. Fetch Water polygons & major rivers/canals
        print(f"Downloading Overture water for Mega-TP.HCM {bbox}...", flush=True)
        water_table = core.record_batch_reader("water", bbox).read_all()
        water_rows = water_table.to_pydict()
        water_subtypes = water_rows.get("subtype", [None] * water_table.num_rows)
        water_classes = water_rows.get("class", [None] * water_table.num_rows)
        water_geoms = water_rows["geometry"]

        water_polys = []
        waterways = []

        for row_index in range(water_table.num_rows):
            subtype = str(water_subtypes[row_index] or "").lower()
            water_class = str(water_classes[row_index] or "").lower()
            raw_geom = from_wkb(water_geoms[row_index])
            if raw_geom.is_empty:
                continue
            clipped = raw_geom.intersection(clip_box)
            if clipped.is_empty:
                continue

            is_marine = subtype in ("ocean", "sea") or water_class in ("ocean", "sea", "bay", "strait")
            for poly in iter_polygons(clipped):
                tolerance_deg = 0.0008 if is_marine else 0.00045
                simplified = poly.simplify(tolerance_deg, preserve_topology=True)
                for part_poly in iter_polygons(simplified):
                    coords = list(part_poly.exterior.coords)[:-1]
                    if len(coords) < 3:
                        continue
                    flat_xz = coords_to_flat_xz(coords)
                    area_sq_world = polygon_area_sq_world(flat_xz)
                    min_area = 25.0 if is_marine else 320.0
                    if area_sq_world >= min_area:
                        water_polys.append(flat_xz)

            if subtype in ("river", "canal") or water_class in ("river", "canal"):
                for line in iter_linestrings(clipped):
                    simplified = line.simplify(0.0004, preserve_topology=False)
                    if len(simplified.coords) < 2:
                        continue
                    flat_xz = coords_to_flat_xz(list(simplified.coords))
                    if polyline_length_world(flat_xz) >= 90.0:
                        waterways.append(flat_xz)

        print(f"  waterPolys={len(water_polys)}, waterways={len(waterways)}", flush=True)

        # 2. Fetch large regional mangrove/forest/wetland/park zones (Cần Giờ, Củ Chi, Mã Đà, etc.)
        print("Downloading Overture land_cover...", flush=True)
        land_table = core.record_batch_reader("land_cover", bbox).read_all()
        land_rows = land_table.to_pydict()
        land_subtypes = land_rows.get("subtype", [None] * land_table.num_rows)
        land_geoms = land_rows["geometry"]
        land_zones = []

        for row_index in range(land_table.num_rows):
            subtype = str(land_subtypes[row_index] or "").lower()
            if subtype not in ("forest", "wetland", "shrub", "grass"):
                continue
            raw_geom = from_wkb(land_geoms[row_index])
            if raw_geom.is_empty:
                continue
            clipped = raw_geom.intersection(clip_box)
            if clipped.is_empty:
                continue
            for poly in iter_polygons(clipped):
                simplified = poly.simplify(0.0009, preserve_topology=True)
                for part_poly in iter_polygons(simplified):
                    coords = list(part_poly.exterior.coords)[:-1]
                    if len(coords) < 3:
                        continue
                    flat_xz = coords_to_flat_xz(coords)
                    if polygon_area_sq_world(flat_xz) >= 3500.0:
                        land_zones.append(flat_xz)

        print(f"  landZones={len(land_zones)}", flush=True)

    # 3. Fetch major regional road arteries (motorway, trunk, primary, secondary, tertiary, HCMC unclassified + bus corridors)
    bus_corridor_grid = build_bus_corridor_grid(Path("public/data/ebms-routes.json"))
    print(f"Loaded bus_corridor_grid cells={len(bus_corridor_grid)}", flush=True)
    print("Downloading Overture road segments...", flush=True)
    road_table = core.record_batch_reader("segment", bbox).read_all()
    road_subtypes = road_table["subtype"].to_pylist()
    road_classes = road_table["class"].to_pylist()
    road_flags = road_table["road_flags"].to_pylist()
    road_geoms = road_table["geometry"].to_pylist()

    lines_by_kind: dict[int, list[LineString]] = {0: [], 1: [], 2: [], 3: []}
    for row_index in range(road_table.num_rows):
        if road_subtypes[row_index] != "road":
            continue
        road_class = road_classes[row_index] or ""
        kind_code = CLASS_TO_KIND.get(road_class)
        raw_geom = from_wkb(road_geoms[row_index])
        if raw_geom.is_empty or not isinstance(raw_geom, LineString) or len(raw_geom.coords) < 2:
            continue
        min_lon, min_lat, max_lon, max_lat = raw_geom.bounds
        if kind_code is None:
            if road_class == "unclassified":
                in_suburban = not (
                    max_lon < SUBURBAN_UNCLASSIFIED_BBOX[0]
                    or min_lon > SUBURBAN_UNCLASSIFIED_BBOX[2]
                    or max_lat < SUBURBAN_UNCLASSIFIED_BBOX[1]
                    or min_lat > SUBURBAN_UNCLASSIFIED_BBOX[3]
                )
                if in_suburban:
                    kind_code = 3
            if kind_code is None and (road_class == "unclassified" or road_class in CORRIDOR_LOCAL_CLASSES):
                fully_in_core = (
                    min_lon >= CORE_SAIGON_EXCLUSION_BBOX[0]
                    and max_lon <= CORE_SAIGON_EXCLUSION_BBOX[2]
                    and min_lat >= CORE_SAIGON_EXCLUSION_BBOX[1]
                    and max_lat <= CORE_SAIGON_EXCLUSION_BBOX[3]
                )
                if fully_in_core:
                    continue
                first_coord = raw_geom.coords[0]
                last_coord = raw_geom.coords[-1]
                mid_coord = raw_geom.coords[len(raw_geom.coords) // 2]
                if (
                    point_in_corridor_grid(first_coord[0], first_coord[1], bus_corridor_grid)
                    or point_in_corridor_grid(mid_coord[0], mid_coord[1], bus_corridor_grid)
                    or point_in_corridor_grid(last_coord[0], last_coord[1], bus_corridor_grid)
                ):
                    kind_code = 3
            if kind_code is None:
                continue
        if has_skip_road_flag(road_flags[row_index]):
            continue

        if min_lon < LON_MIN or max_lon > LON_MAX or min_lat < LAT_MIN or max_lat > LAT_MAX:
            clipped = raw_geom.intersection(clip_box)
            for part_line in iter_linestrings(clipped):
                if len(part_line.coords) >= 2:
                    lines_by_kind[kind_code].append(part_line)
        else:
            lines_by_kind[kind_code].append(raw_geom)

    roads_out: list[dict[str, object]] = []
    kind_counts = {0: 0, 1: 0, 2: 0, 3: 0}
    tolerance_by_kind = {0: 0.00018, 1: 0.00022, 2: 0.00028, 3: 0.00032}
    min_length_by_kind = {0: 0.4, 1: 0.8, 2: 1.5, 3: 2.0}

    for kind_code in (0, 1, 2, 3):
        raw_lines = lines_by_kind[kind_code]
        if not raw_lines:
            continue
        merged_lines = linemerge(raw_lines)
        tolerance_deg = tolerance_by_kind[kind_code]
        min_length = min_length_by_kind[kind_code]
        for line in iter_linestrings(merged_lines):
            simplified = line.simplify(tolerance_deg, preserve_topology=False)
            for simplified_part in iter_linestrings(simplified):
                if len(simplified_part.coords) < 2:
                    continue
                flat_xz = coords_to_flat_xz(list(simplified_part.coords))
                if polyline_length_world(flat_xz) < min_length:
                    continue
                roads_out.append({"k": kind_code, "xz": flat_xz})
                kind_counts[kind_code] += 1

    payload = {
        "waterPolys": water_polys,
        "waterways": waterways,
        "landZones": land_zones,
        "roads": roads_out,
    }
    output_path.write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    size_mb = output_path.stat().st_size / (1024 * 1024)
    print(
        f"Wrote {output_path} ({size_mb:.2f} MB) -> "
        f"highways={kind_counts[0]}, primary={kind_counts[1]}, secondary={kind_counts[2]}, tertiary={kind_counts[3]}, "
        f"waterPolys={len(water_polys)}, waterways={len(waterways)}, landZones={len(land_zones)}"
    )


if __name__ == "__main__":
    main()
