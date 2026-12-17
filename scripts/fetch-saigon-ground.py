"""Bake a georeferenced Saigon aerial satellite ground texture (saigon-ground.jpg) aligned to local (x, z) world coords."""

from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import math
from pathlib import Path
import urllib.request

import numpy as np
from PIL import Image, ImageEnhance

ORIGIN_LAT = 10.7769
ORIGIN_LNG = 106.7009
METERS_PER_UNIT = 10.0
EARTH_RADIUS_M = 6378137.0
DEG_TO_RAD = math.pi / 180.0
COS_ORIGIN = math.cos(ORIGIN_LAT * DEG_TO_RAD)

GROUND_HALF_EXTENT = 640.0
OUTPUT_SIZE = 2048
ZOOM = 14
TILE_SIZE = 256
TILE_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"


def world_to_lng_lat(world_x: np.ndarray, world_z: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    longitude = ORIGIN_LNG + (world_x * METERS_PER_UNIT) / (DEG_TO_RAD * EARTH_RADIUS_M * COS_ORIGIN)
    latitude = ORIGIN_LAT + (-world_z * METERS_PER_UNIT) / (DEG_TO_RAD * EARTH_RADIUS_M)
    return longitude, latitude


def lng_lat_to_tile_float(longitude: float, latitude: float, zoom: int) -> tuple[float, float]:
    scale = 2**zoom
    tile_x = (longitude + 180.0) / 360.0 * scale
    lat_rad = math.radians(latitude)
    tile_y = (1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * scale
    return tile_x, tile_y


def fetch_tile(coords: tuple[int, int]) -> tuple[int, int, Image.Image]:
    tile_x, tile_y = coords
    url = TILE_URL.format(z=ZOOM, x=tile_x, y=tile_y)
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=20) as response:
        payload = response.read()
    image = Image.open(BytesIO(payload)).convert("RGB")
    return tile_x, tile_y, image


def main() -> None:
    lng_west, lat_north = world_to_lng_lat(np.array([-GROUND_HALF_EXTENT]), np.array([-GROUND_HALF_EXTENT]))
    lng_east, lat_south = world_to_lng_lat(np.array([GROUND_HALF_EXTENT]), np.array([GROUND_HALF_EXTENT]))

    tx_min_f, ty_min_f = lng_lat_to_tile_float(float(lng_west[0]), float(lat_north[0]), ZOOM)
    tx_max_f, ty_max_f = lng_lat_to_tile_float(float(lng_east[0]), float(lat_south[0]), ZOOM)

    tx_min = int(math.floor(tx_min_f))
    tx_max = int(math.floor(tx_max_f))
    ty_min = int(math.floor(ty_min_f))
    ty_max = int(math.floor(ty_max_f))

    tile_coords = [(tx, ty) for ty in range(ty_min, ty_max + 1) for tx in range(tx_min, tx_max + 1)]
    print(f"Fetching {len(tile_coords)} Esri World Imagery tiles at z={ZOOM} ({tx_min}..{tx_max}, {ty_min}..{ty_max})...")

    mosaic_width = (tx_max - tx_min + 1) * TILE_SIZE
    mosaic_height = (ty_max - ty_min + 1) * TILE_SIZE
    mosaic = Image.new("RGB", (mosaic_width, mosaic_height))

    with ThreadPoolExecutor(max_workers=10) as pool:
        for tx, ty, tile_img in pool.map(fetch_tile, tile_coords):
            mosaic.paste(tile_img, ((tx - tx_min) * TILE_SIZE, (ty - ty_min) * TILE_SIZE))

    mosaic_arr = np.asarray(mosaic, dtype=np.float32)

    # Reproject onto tangent-plane world grid [-GROUND_HALF_EXTENT, +GROUND_HALF_EXTENT]
    pixel_centers = (np.arange(OUTPUT_SIZE, dtype=np.float64) + 0.5) / OUTPUT_SIZE
    axis_world = -GROUND_HALF_EXTENT + pixel_centers * (2.0 * GROUND_HALF_EXTENT)
    grid_x, grid_z = np.meshgrid(axis_world, axis_world)

    grid_lng, grid_lat = world_to_lng_lat(grid_x, grid_z)
    scale = 2**ZOOM
    tile_x_f = (grid_lng + 180.0) / 360.0 * scale
    lat_rad = np.radians(grid_lat)
    tile_y_f = (1.0 - np.arcsinh(np.tan(lat_rad)) / math.pi) / 2.0 * scale

    src_x = np.clip((tile_x_f - tx_min) * TILE_SIZE, 0.0, mosaic_width - 1.001)
    src_y = np.clip((tile_y_f - ty_min) * TILE_SIZE, 0.0, mosaic_height - 1.001)

    x0 = np.floor(src_x).astype(np.int32)
    y0 = np.floor(src_y).astype(np.int32)
    x1 = np.minimum(x0 + 1, mosaic_width - 1)
    y1 = np.minimum(y0 + 1, mosaic_height - 1)
    wx = (src_x - x0)[..., None].astype(np.float32)
    wy = (src_y - y0)[..., None].astype(np.float32)

    sampled = (
        mosaic_arr[y0, x0] * (1.0 - wx) * (1.0 - wy)
        + mosaic_arr[y0, x1] * wx * (1.0 - wy)
        + mosaic_arr[y1, x0] * (1.0 - wx) * wy
        + mosaic_arr[y1, x1] * wx * wy
    )

    # Gently lift dark shadows (~10%) and blend outer 12% margin smoothly into neutral horizon
    lifted = np.clip(sampled * 0.90 + 25.0, 0.0, 255.0)
    margin = int(OUTPUT_SIZE * 0.12)
    coords_1d = np.arange(OUTPUT_SIZE, dtype=np.float32)
    edge_dist = np.minimum(coords_1d, (OUTPUT_SIZE - 1) - coords_1d) / float(margin)
    ramp = np.clip(edge_dist, 0.0, 1.0)
    ramp_smooth = ramp * ramp * (3.0 - 2.0 * ramp)
    edge_alpha = np.minimum(ramp_smooth[None, :], ramp_smooth[:, None])[..., None]
    horizon_rgb = np.array([216.0, 219.0, 222.0], dtype=np.float32)
    blended = np.clip(lifted * edge_alpha + horizon_rgb * (1.0 - edge_alpha), 0.0, 255.0).astype(np.uint8)

    output_image = Image.fromarray(blended, mode="RGB")
    output_image = ImageEnhance.Color(output_image).enhance(0.82)
    output_image = ImageEnhance.Contrast(output_image).enhance(0.92)

    out_path = Path("public/data/saigon-ground.jpg")
    output_image.save(out_path, format="JPEG", quality=86, optimize=True, progressive=True)
    size_kb = out_path.stat().st_size / 1024
    print(f"Saved {out_path} ({output_image.size[0]}x{output_image.size[1]}, {size_kb:.1f} KB)")


if __name__ == "__main__":
    main()
