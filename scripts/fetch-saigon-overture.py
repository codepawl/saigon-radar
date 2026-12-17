"""Bake Overture Maps (building + building_part) footprints & Google Open Buildings 2.5D Temporal heights into saigon-city.json."""

import json
import math
from pathlib import Path

import numpy as np
import rasterio
from overturemaps import core
from pyproj import Transformer
from rasterio.enums import Resampling
from rasterio.windows import from_bounds
from shapely import from_wkb
from shapely.geometry import MultiPolygon, Polygon

ORIGIN_LAT = 10.7769
ORIGIN_LNG = 106.7009
METERS_PER_UNIT = 10.0
EARTH_RADIUS_M = 6378137.0
DEG_TO_RAD = math.pi / 180.0
COS_ORIGIN = math.cos(ORIGIN_LAT * DEG_TO_RAD)

LON_MIN, LAT_MIN, LON_MAX, LAT_MAX = 106.634, 10.727, 106.762, 10.828
GOOGLE_25D_COG_URL = (
    "/vsicurl/https://storage.googleapis.com/open-buildings-temporal-data/v1/geotiffs/"
    "31754_2023_06_30/tile_TJmqX_9eRXo.tif"
)
MAX_BUILDINGS = 56000


def lng_lat_to_world(longitude: float, latitude: float) -> tuple[float, float]:
    east_meters = (longitude - ORIGIN_LNG) * DEG_TO_RAD * EARTH_RADIUS_M * COS_ORIGIN
    north_meters = (latitude - ORIGIN_LAT) * DEG_TO_RAD * EARTH_RADIUS_M
    return east_meters / METERS_PER_UNIT, -north_meters / METERS_PER_UNIT


def round1(value: float) -> float:
    return round(value, 1)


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


def polygon_area_sqm(points_world: list[tuple[float, float]]) -> float:
    area_world = 0.0
    count = len(points_world)
    for index in range(count):
        ax, az = points_world[index]
        bx, bz = points_world[(index + 1) % count]
        area_world += ax * bz - bx * az
    return abs(area_world) * 0.5 * METERS_PER_UNIT * METERS_PER_UNIT


def classify_building_kind(subtype: str | None, building_class: str | None, height_m: float) -> int:
    text = f"{subtype or ''} {building_class or ''}".lower()
    if any(
        token in text
        for token in (
            "civic",
            "public",
            "religious",
            "church",
            "cathedral",
            "temple",
            "hospital",
            "university",
            "school",
            "government",
            "historic",
            "museum",
            "transportation",
            "train_station",
        )
    ):
        return 3
    if height_m >= 32.0 or any(token in text for token in ("commercial", "office", "hotel")):
        return 2
    if height_m >= 15.0 or any(token in text for token in ("apartments", "residential", "retail")):
        return 1
    return 0


def load_google_height_raster():
    transformer = Transformer.from_crs("EPSG:4326", "EPSG:32648", always_xy=True)
    utm_left, utm_bottom = transformer.transform(LON_MIN, LAT_MIN)
    utm_right, utm_top = transformer.transform(LON_MAX, LAT_MAX)

    print("Opening Google Open Buildings 2.5D Temporal 2023 COG...")
    with rasterio.open(GOOGLE_25D_COG_URL) as dataset:
        window = from_bounds(utm_left, utm_bottom, utm_right, utm_top, dataset.transform)
        height_grid = dataset.read(
            2,
            window=window,
            out_shape=(1900, 2400),
            resampling=Resampling.max,
            boundless=True,
            fill_value=np.nan,
        )
    print(f"Loaded Google 2.5D height grid shape={height_grid.shape}")
    return transformer, height_grid, (utm_left, utm_bottom, utm_right, utm_top)


def extract_polygons(wkb_bytes: bytes) -> list[Polygon]:
    geom = from_wkb(wkb_bytes)
    if geom.is_empty:
        return []
    if isinstance(geom, Polygon):
        return [geom]
    if isinstance(geom, MultiPolygon):
        return [poly for poly in geom.geoms if not poly.is_empty]
    return []


def main() -> None:
    city_path = Path("public/data/saigon-city.json")
    city_data = json.loads(city_path.read_text(encoding="utf-8"))

    water_boxes = []
    for polygon in city_data.get("waterPolys", []):
        xs = polygon[0::2]
        zs = polygon[1::2]
        if xs and zs:
            water_boxes.append((min(xs), max(xs), min(zs), max(zs), polygon))

    def is_in_water(px: float, pz: float) -> bool:
        for min_x, max_x, min_z, max_z, polygon in water_boxes:
            if min_x <= px <= max_x and min_z <= pz <= max_z and point_in_polygon_xz(px, pz, polygon):
                return True
        return False

    transformer, height_grid, utm_bounds = load_google_height_raster()
    utm_left, utm_bottom, utm_right, utm_top = utm_bounds
    grid_rows, grid_cols = height_grid.shape

    def sample_google_height_meters(longitude: float, latitude: float) -> float | None:
        east_x, north_y = transformer.transform(longitude, latitude)
        if not (utm_left <= east_x <= utm_right and utm_bottom <= north_y <= utm_top):
            return None
        col = int((east_x - utm_left) / (utm_right - utm_left) * grid_cols)
        row = int((utm_top - north_y) / (utm_top - utm_bottom) * grid_rows)
        row = max(0, min(grid_rows - 1, row))
        col = max(0, min(grid_cols - 1, col))
        patch = height_grid[max(0, row - 1) : min(grid_rows, row + 2), max(0, col - 1) : min(grid_cols, col + 2)]
        valid = patch[np.isfinite(patch) & (patch > 2.5) & (patch < 250.0)]
        if valid.size == 0:
            return None
        return float(np.max(valid))

    bbox = (LON_MIN, LAT_MIN, LON_MAX, LAT_MAX)
    print("Downloading Overture Maps building_part rows...")
    part_table = core.record_batch_reader("building_part", bbox).read_all()
    print(f"Fetched {part_table.num_rows} Overture building_part rows.")

    print("Downloading Overture Maps building rows...")
    building_table = core.record_batch_reader("building", bbox).read_all()
    print(f"Fetched {building_table.num_rows} Overture building rows.")

    parent_ids_with_parts: set[str] = set()
    candidates = []
    source_counts = {"overture_height": 0, "overture_floors": 0, "google_25d": 0, "fallback": 0}
    part_kept_count = 0

    def process_row(
        wkb_bytes: bytes,
        explicit_height,
        num_floors,
        min_height,
        subtype: str | None,
        building_class: str | None,
        is_part: bool,
        parent_building_id: str | None = None,
    ) -> bool:
        nonlocal part_kept_count
        polygons = extract_polygons(wkb_bytes)
        if not polygons:
            return False

        poly = max(polygons, key=lambda candidate: candidate.area)
        simplified = poly.simplify(0.000012, preserve_topology=True)
        if simplified.is_empty or not isinstance(simplified, Polygon):
            simplified = poly
        coords = list(simplified.exterior.coords)[:-1]
        if len(coords) < 3:
            return False
        if len(coords) > 16:
            step = len(coords) / 16.0
            coords = [coords[int(index * step)] for index in range(16)]

        world_pts = [lng_lat_to_world(float(lon), float(lat)) for lon, lat in coords]
        area_sqm = polygon_area_sqm(world_pts)
        if area_sqm < 20.0:
            return False

        center_x = sum(pt[0] for pt in world_pts) / len(world_pts)
        center_z = sum(pt[1] for pt in world_pts) / len(world_pts)
        if is_in_water(center_x, center_z):
            return False

        centroid = simplified.centroid
        height_m = None
        source_key = "fallback"
        if explicit_height is not None:
            parsed = float(explicit_height)
            if 2.0 < parsed < 500.0:
                height_m = parsed
                source_key = "overture_height"
        if height_m is None and num_floors is not None:
            floors = float(num_floors)
            if 0.0 < floors < 130.0:
                height_m = max(4.0, floors * 3.5)
                source_key = "overture_floors"
        if height_m is None:
            google_h = sample_google_height_meters(float(centroid.x), float(centroid.y))
            if google_h is not None and google_h >= 3.0:
                height_m = google_h
                source_key = "google_25d"
        if height_m is None:
            height_m = max(5.5, min(14.0, (area_sqm ** 0.5) * 0.45))
            source_key = "fallback"

        min_h_m = float(min_height) if min_height is not None else 0.0
        span_h_m = height_m - min_h_m if min_h_m > 0.5 and height_m > min_h_m + 1.5 else height_m
        if min_h_m <= 0.5:
            min_h_m = 0.0

        in_core = abs(center_x) <= 240.0 and abs(center_z) <= 210.0
        if not is_part:
            if in_core and area_sqm < 34.0 and height_m < 12.0:
                return False
            if not in_core and area_sqm < 52.0 and height_m < 12.0:
                return False

        flat_xz: list[float] = []
        for wx, wz in world_pts:
            flat_xz.append(round1(wx))
            flat_xz.append(round1(wz))

        entry: dict = {
            "xz": flat_xz,
            "h": round1(span_h_m / METERS_PER_UNIT),
            "k": classify_building_kind(subtype, building_class, height_m),
        }
        if min_h_m > 0.5:
            entry["b"] = round1(min_h_m / METERS_PER_UNIT)

        cell_key = (int(math.floor(center_x / 100.0)), int(math.floor(center_z / 100.0)))
        score = (1 if is_part else 0, height_m * 0.7 + area_sqm * 0.02)
        candidates.append((cell_key, in_core, score, source_key, is_part, entry))
        if is_part and parent_building_id:
            parent_ids_with_parts.add(parent_building_id)
        if is_part:
            part_kept_count += 1
        return True

    part_dict = part_table.to_pydict()
    for row_index in range(part_table.num_rows):
        if part_dict["is_underground"][row_index]:
            continue
        process_row(
            wkb_bytes=part_dict["geometry"][row_index],
            explicit_height=part_dict["height"][row_index],
            num_floors=part_dict["num_floors"][row_index],
            min_height=part_dict["min_height"][row_index],
            subtype=None,
            building_class=None,
            is_part=True,
            parent_building_id=part_dict["building_id"][row_index],
        )

    building_dict = building_table.to_pydict()
    skipped_parents = 0
    for row_index in range(building_table.num_rows):
        if building_dict["is_underground"][row_index]:
            continue
        building_id = building_dict["id"][row_index]
        if building_id in parent_ids_with_parts:
            skipped_parents += 1
            continue
        process_row(
            wkb_bytes=building_dict["geometry"][row_index],
            explicit_height=building_dict["height"][row_index],
            num_floors=building_dict["num_floors"][row_index],
            min_height=building_dict["min_height"][row_index],
            subtype=building_dict["subtype"][row_index],
            building_class=building_dict["class"][row_index],
            is_part=False,
        )

    # Spatially balanced cell stratification so outer districts never go bare
    cells: dict[tuple[int, int], list[tuple[bool, tuple[int, float], str, bool, dict]]] = {}
    for cell_key, in_core, score, source_key, is_part, entry in candidates:
        cells.setdefault(cell_key, []).append((in_core, score, source_key, is_part, entry))

    selected: list[tuple[str, bool, dict]] = []
    leftovers: list[tuple[bool, tuple[int, float], str, bool, dict]] = []
    PER_CELL_QUOTA = 380

    for cell_items in cells.values():
        cell_items.sort(key=lambda item: item[1], reverse=True)
        for index, item in enumerate(cell_items):
            if index < PER_CELL_QUOTA and len(selected) < MAX_BUILDINGS:
                selected.append((item[2], item[3], item[4]))
            else:
                leftovers.append(item)

    if len(selected) < MAX_BUILDINGS and leftovers:
        leftovers.sort(key=lambda item: (1 if item[0] else 0, item[1]), reverse=True)
        remaining_slots = MAX_BUILDINGS - len(selected)
        for _, _, source_key, is_part, entry in leftovers[:remaining_slots]:
            selected.append((source_key, is_part, entry))

    kept_buildings = []
    kept_parts = 0
    for source_key, is_part, entry in selected:
        source_counts[source_key] += 1
        if is_part:
            kept_parts += 1
        kept_buildings.append(entry)

    city_data["buildings"] = kept_buildings
    city_data["buildingCount"] = len(kept_buildings)
    city_data["buildingSources"] = {
        "overtureBuildingParts": kept_parts,
        "skippedParentsWithParts": skipped_parents,
        **source_counts,
    }

    encoded = json.dumps(city_data, separators=(",", ":"))
    city_path.write_text(encoded, encoding="utf-8")
    size_mb = len(encoded.encode("utf-8")) / (1024 * 1024)
    print(
        f"Baked saigon-city.json: {size_mb:.2f} MB | buildings={len(kept_buildings)} "
        f"(parts={kept_parts}, skippedParents={skipped_parents}) | sources={source_counts}"
    )


if __name__ == "__main__":
    main()
