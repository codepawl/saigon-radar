"""Bake Overture Maps theme=transportation roads, ramps, bridges, one-way flags, and tunnels into public/data/saigon-city.json."""

import argparse
import json
import math
import urllib.parse
import urllib.request
from pathlib import Path

ORIGIN_LAT = 10.7769
ORIGIN_LNG = 106.7009
METERS_PER_UNIT = 10.0
EARTH_RADIUS_M = 6378137.0
DEG_TO_RAD = math.pi / 180.0
COS_ORIGIN = math.cos(ORIGIN_LAT * DEG_TO_RAD)

# Full arterial + unified core residential bbox
ARTERIAL_BBOX = (106.632, 10.725, 106.766, 10.830)
CORE_RESIDENTIAL_BBOX = ARTERIAL_BBOX

ARTERIAL_CLASSES = {'motorway', 'trunk', 'primary', 'secondary', 'tertiary'}
LOCAL_CLASSES = {'residential', 'unclassified', 'living_street', 'pedestrian'}
SERVICE_CLASSES = {'service'}
ALLOWED_CLASSES = ARTERIAL_CLASSES | LOCAL_CLASSES | SERVICE_CLASSES
OSM_SUPPLEMENT_CLASSES = {'busway'}
SKIP_FLAGS = {'is_under_construction', 'is_abandoned'}
OVERPASS_ENDPOINTS = (
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
)


def lng_lat_to_world(longitude: float, latitude: float) -> tuple[float, float]:
    east_meters = (longitude - ORIGIN_LNG) * DEG_TO_RAD * EARTH_RADIUS_M * COS_ORIGIN
    north_meters = (latitude - ORIGIN_LAT) * DEG_TO_RAD * EARTH_RADIUS_M
    return east_meters / METERS_PER_UNIT, -north_meters / METERS_PER_UNIT


def round2(value: float) -> float:
    return round(value, 2)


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


def compute_box(flat_xz: list[float]) -> tuple[float, float, float, float]:
    xs = flat_xz[0::2]
    zs = flat_xz[1::2]
    return min(xs), max(xs), min(zs), max(zs)


def in_any_water(px: float, pz: float, water_records: list[tuple[list[float], tuple[float, float, float, float]]]) -> bool:
    for poly_xz, (min_x, max_x, min_z, max_z) in water_records:
        if px < min_x or px > max_x or pz < min_z or pz > max_z:
            continue
        if point_in_polygon_xz(px, pz, poly_xz):
            return True
    return False


def simplify_world(points: list[tuple[float, float]], tolerance_world: float) -> list[tuple[float, float]]:
    if len(points) <= 2:
        return points
    keep = [False] * len(points)
    keep[0] = True
    keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        start_idx, end_idx = stack.pop()
        ax, az = points[start_idx]
        bx, bz = points[end_idx]
        dx, dz = bx - ax, bz - az
        len_sq = dx * dx + dz * dz
        max_dist = 0.0
        max_idx = -1
        for point_index in range(start_idx + 1, end_idx):
            px, pz = points[point_index]
            if len_sq < 1e-9:
                dist = math.hypot(px - ax, pz - az)
            else:
                t = max(0.0, min(1.0, ((px - ax) * dx + (pz - az) * dz) / len_sq))
                dist = math.hypot(px - (ax + t * dx), pz - (az + t * dz))
            if dist > max_dist:
                max_dist = dist
                max_idx = point_index
        if max_dist > tolerance_world and max_idx != -1:
            keep[max_idx] = True
            stack.append((start_idx, max_idx))
            stack.append((max_idx, end_idx))
    return [pt for pt, flag in zip(points, keep) if flag]


def rule_matches_fraction(between: list[float] | None, mid_fraction: float) -> bool:
    if not between or len(between) != 2:
        return True
    return between[0] - 1e-5 <= mid_fraction <= between[1] + 1e-5


def resolve_oneway(access_rules: list[dict] | None) -> int:
    """Returns +1 for one-way forward, -1 for one-way backward (must reverse), 0 for two-way."""
    if not access_rules:
        return 0
    for rule in access_rules:
        if rule.get('access_type') != 'denied':
            continue
        when = rule.get('when') or {}
        if when.get('mode') or when.get('vehicle') or when.get('during'):
            continue
        heading = when.get('heading')
        if heading == 'backward':
            return 1
        if heading == 'forward':
            return -1
    return 0


def fetch_osm_supplement_roads(
    water_records: list[tuple[list[float], tuple[float, float, float, float]]],
) -> tuple[list[dict], dict[str, int]]:
    south, west, north, east = ARTERIAL_BBOX[1], ARTERIAL_BBOX[0], ARTERIAL_BBOX[3], ARTERIAL_BBOX[2]
    query = (
        '[out:json][timeout:25];('
        f'way["highway"="busway"]({south},{west},{north},{east});'
        ');out body;>;out skel qt;'
    )
    encoded_body = urllib.parse.urlencode({'data': query}).encode('utf-8')
    elements: list[dict] = []
    last_error: Exception | None = None

    for endpoint in OVERPASS_ENDPOINTS:
        try:
            request = urllib.request.Request(
                endpoint,
                data=encoded_body,
                headers={'User-Agent': 'saigon-radar-builder/1.0'},
            )
            with urllib.request.urlopen(request, timeout=30) as response:
                raw_text = response.read().decode('utf-8-sig')
            payload = json.loads(raw_text)
            candidate_elements = payload.get('elements')
            if isinstance(candidate_elements, list):
                elements = candidate_elements
                print(f'Fetched {len(elements)} OSM elements from {endpoint}')
                break
        except Exception as error:
            last_error = error
            print(f'Overpass mirror failed ({endpoint}): {error}')

    if not elements and last_error is not None:
        raise RuntimeError(f'All Overpass mirrors failed: {last_error}')

    node_lookup: dict[int, tuple[float, float]] = {}
    for element in elements:
        if element.get('type') == 'node' and 'lon' in element and 'lat' in element:
            node_lookup[int(element['id'])] = (float(element['lon']), float(element['lat']))

    supplement_roads: list[dict] = []
    counts = {'busway': 0, 'pedestrian': 0, 'bridge': 0, 'oneway': 0}

    for element in elements:
        if element.get('type') != 'way':
            continue
        tags = element.get('tags') or {}
        highway_type = (tags.get('highway') or '').strip()
        if highway_type not in OSM_SUPPLEMENT_CLASSES:
            continue
        if (tags.get('area') or '').strip().lower() == 'yes':
            continue
        if (tags.get('tunnel') or '').strip().lower() == 'yes':
            continue

        node_ids = element.get('nodes') or []
        coords = [node_lookup[node_id] for node_id in node_ids if node_id in node_lookup]
        if len(coords) < 2:
            continue

        world_points = [lng_lat_to_world(longitude, latitude) for longitude, latitude in coords]
        if any(abs(point_x) > 940 or abs(point_z) > 940 for point_x, point_z in world_points):
            continue

        oneway_tag = (tags.get('oneway') or '').strip().lower()
        oneway_flag = 0
        if oneway_tag == '-1':
            world_points.reverse()
            oneway_flag = 1
        elif oneway_tag in {'yes', 'true', '1'}:
            oneway_flag = 1

        simplified = simplify_world(world_points, 0.12)
        if len(simplified) < 2:
            continue

        total_length = sum(
            math.hypot(
                simplified[point_index + 1][0] - simplified[point_index][0],
                simplified[point_index + 1][1] - simplified[point_index][1],
            )
            for point_index in range(len(simplified) - 1)
        )
        if total_length < 0.18:
            continue

        flat_xz: list[float] = []
        for point_x, point_z in simplified:
            flat_xz.append(round2(point_x))
            flat_xz.append(round2(point_z))

        is_bridge = (tags.get('bridge') or '').strip().lower() == 'yes'
        if not is_bridge:
            for offset in range(0, len(flat_xz) - 2, 2):
                ax, az, bx, bz = flat_xz[offset], flat_xz[offset + 1], flat_xz[offset + 2], flat_xz[offset + 3]
                if (
                    in_any_water((ax + bx) * 0.5, (az + bz) * 0.5, water_records)
                    or in_any_water(ax * 0.25 + bx * 0.75, az * 0.25 + bz * 0.75, water_records)
                    or in_any_water(ax * 0.75 + bx * 0.25, az * 0.75 + bz * 0.25, water_records)
                ):
                    is_bridge = True
                    break

        road_entry: dict = {
            'kind': highway_type,
            'name': (tags.get('name') or '').strip(),
            'xz': flat_xz,
        }
        if is_bridge:
            road_entry['bridge'] = 1
            counts['bridge'] += 1
        if oneway_flag != 0:
            road_entry['oneway'] = 1
            counts['oneway'] += 1

        counts[highway_type] += 1
        supplement_roads.append(road_entry)

    return supplement_roads, counts


def main() -> None:
    parser = argparse.ArgumentParser(description='Bake Overture + OSM supplement roads into saigon-city.json')
    parser.add_argument(
        '--osm-supplement-only',
        action='store_true',
        help='Only refresh OSM busway + linear pedestrian ways inside existing saigon-city.json',
    )
    parsed_args = parser.parse_args()

    city_path = Path('public/data/saigon-city.json')
    city = json.loads(city_path.read_text(encoding='utf-8'))

    water_records = [(poly, compute_box(poly)) for poly in city.get('waterPolys', [])]

    if parsed_args.osm_supplement_only:
        existing_roads = [
            road for road in city.get('roads', []) if road.get('kind') not in OSM_SUPPLEMENT_CLASSES
        ]
        supplement_roads, supplement_counts = fetch_osm_supplement_roads(water_records)
        city['roads'] = existing_roads + supplement_roads
        city_path.write_text(json.dumps(city, separators=(',', ':'), ensure_ascii=False), encoding='utf-8')
        size_mb = city_path.stat().st_size / (1024 * 1024)
        print(
            f'Updated {city_path} ({size_mb:.2f} MB) | base_roads={len(existing_roads)} | osm_supplement={supplement_counts}'
        )
        return

    from overturemaps import core
    from shapely import from_wkb
    from shapely.geometry import LineString
    from shapely.ops import substring

    print(f'Querying Overture Maps transportation segments in {ARTERIAL_BBOX}...')
    table = core.record_batch_reader('segment', ARTERIAL_BBOX).read_all()
    print(f'Fetched {table.num_rows} raw Overture segments.')

    subtypes = table['subtype'].to_pylist()
    classes = table['class'].to_pylist()
    subclasses = table['subclass'].to_pylist()
    names = table['names'].to_pylist()
    road_flags_col = table['road_flags'].to_pylist()
    level_rules_col = table['level_rules'].to_pylist()
    access_col = table['access_restrictions'].to_pylist()
    geoms = table['geometry'].to_pylist()

    roads_out: list[dict] = []
    tunnels_out: list[dict] = []
    stats = {'surface': 0, 'bridge': 0, 'tunnel': 0, 'oneway': 0, 'link': 0, 'skipped_construction': 0}

    for row_index in range(table.num_rows):
        if subtypes[row_index] != 'road':
            continue
        road_class = classes[row_index] or ''
        if road_class not in ALLOWED_CLASSES:
            continue

        geom = from_wkb(geoms[row_index])
        if geom.is_empty or not isinstance(geom, LineString) or len(geom.coords) < 2:
            continue

        # Keep residential and qualifying service roads inside expanded Saigon urban bbox
        if road_class in LOCAL_CLASSES or road_class in SERVICE_CLASSES:
            min_lon, min_lat, max_lon, max_lat = geom.bounds
            if (
                max_lon < CORE_RESIDENTIAL_BBOX[0]
                or min_lon > CORE_RESIDENTIAL_BBOX[2]
                or max_lat < CORE_RESIDENTIAL_BBOX[1]
                or min_lat > CORE_RESIDENTIAL_BBOX[3]
            ):
                continue

        flags_rules = road_flags_col[row_index] or []
        level_rules = level_rules_col[row_index] or []
        access_rules = access_col[row_index] or []
        subclass = subclasses[row_index] or ''
        road_name = ((names[row_index] or {}).get('primary') or '').strip()

        # Collect linear-referencing breakpoints from road_flags and level_rules
        breakpoints = {0.0, 1.0}
        for rule in flags_rules:
            between = rule.get('between')
            if between and len(between) == 2:
                breakpoints.add(max(0.0, min(1.0, float(between[0]))))
                breakpoints.add(max(0.0, min(1.0, float(between[1]))))
        for rule in level_rules:
            between = rule.get('between')
            if between and len(between) == 2:
                breakpoints.add(max(0.0, min(1.0, float(between[0]))))
                breakpoints.add(max(0.0, min(1.0, float(between[1]))))

        sorted_breaks = sorted(breakpoints)
        oneway_dir = resolve_oneway(access_rules)

        for break_idx in range(len(sorted_breaks) - 1):
            start_frac = sorted_breaks[break_idx]
            end_frac = sorted_breaks[break_idx + 1]
            if end_frac - start_frac < 1e-4:
                continue
            mid_frac = (start_frac + end_frac) * 0.5

            active_flags: set[str] = set()
            for rule in flags_rules:
                if rule_matches_fraction(rule.get('between'), mid_frac):
                    for value in rule.get('values') or []:
                        active_flags.add(value)

            if active_flags & SKIP_FLAGS:
                stats['skipped_construction'] += 1
                continue

            level_value = 0
            for rule in level_rules:
                if rule_matches_fraction(rule.get('between'), mid_frac):
                    value = rule.get('value')
                    if isinstance(value, (int, float)):
                        level_value = int(value)

            is_tunnel = ('is_tunnel' in active_flags) or (level_value < 0)
            is_bridge = (not is_tunnel) and (('is_bridge' in active_flags) or (level_value > 0))
            is_link = ('is_link' in active_flags) or (subclass == 'link')

            sub_geom = geom if (start_frac <= 1e-5 and end_frac >= 1.0 - 1e-5) else substring(geom, start_frac, end_frac, normalized=True)
            if sub_geom.is_empty or not isinstance(sub_geom, LineString) or len(sub_geom.coords) < 2:
                continue

            world_points = [lng_lat_to_world(coord[0], coord[1]) for coord in sub_geom.coords]
            if oneway_dir == -1:
                world_points.reverse()

            # Ensure all points remain inside our world extent
            if any(abs(px) > 940 or abs(pz) > 940 for px, pz in world_points):
                continue

            tolerance = 0.26 if (road_class in LOCAL_CLASSES or road_class in SERVICE_CLASSES) else 0.15
            simplified = simplify_world(world_points, tolerance)
            if len(simplified) < 2:
                continue

            # Drop degenerate tiny fragments (< 1.8m) and unnamed tiny service driveways (< 8m)
            total_length = sum(
                math.hypot(simplified[i + 1][0] - simplified[i][0], simplified[i + 1][1] - simplified[i][1])
                for i in range(len(simplified) - 1)
            )
            if total_length < 0.18:
                continue
            if road_class in SERVICE_CLASSES and not road_name and total_length < 0.8:
                continue

            flat_xz: list[float] = []
            for px, pz in simplified:
                flat_xz.append(round2(px))
                flat_xz.append(round2(pz))

            if is_tunnel:
                entry: dict = {'kind': road_class, 'name': road_name, 'xz': flat_xz}
                if oneway_dir != 0:
                    entry['oneway'] = 1
                tunnels_out.append(entry)
                stats['tunnel'] += 1
                continue

            # Auto-flag surface spans that actually cross a river/canal polygon as bridges
            if not is_bridge:
                for i in range(0, len(flat_xz) - 2, 2):
                    ax, az, bx, bz = flat_xz[i], flat_xz[i + 1], flat_xz[i + 2], flat_xz[i + 3]
                    if (
                        in_any_water((ax + bx) * 0.5, (az + bz) * 0.5, water_records)
                        or in_any_water(ax * 0.25 + bx * 0.75, az * 0.25 + bz * 0.75, water_records)
                        or in_any_water(ax * 0.75 + bx * 0.25, az * 0.75 + bz * 0.25, water_records)
                    ):
                        is_bridge = True
                        break

            road_entry: dict = {'kind': road_class, 'name': road_name, 'xz': flat_xz}
            if is_bridge:
                road_entry['bridge'] = 1
                stats['bridge'] += 1
            else:
                stats['surface'] += 1
            if oneway_dir != 0:
                road_entry['oneway'] = 1
                stats['oneway'] += 1
            if is_link:
                road_entry['link'] = 1
                stats['link'] += 1
            roads_out.append(road_entry)

    supplement_roads, supplement_counts = fetch_osm_supplement_roads(water_records)
    city['roads'] = roads_out + supplement_roads
    city['tunnels'] = tunnels_out
    city_path.write_text(json.dumps(city, separators=(',', ':'), ensure_ascii=False), encoding='utf-8')
    size_mb = city_path.stat().st_size / (1024 * 1024)
    print(f'Wrote {city_path} ({size_mb:.2f} MB) | stats={stats} | osm_supplement={supplement_counts}')


if __name__ == '__main__':
    main()
