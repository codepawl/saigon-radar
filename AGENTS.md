# Saigon Radar

Live 3D Ho Chi Minh City ground traffic radar powered by `@codepawlhq/crucible` and Cloudflare Workers.

## Rules

- Keep `@codepawlhq/crucible` as the sole 3D WebGL2 renderer.
- Never fabricate live traffic or bus coordinates; label timetable data (Metro Line 1) explicitly.
- Keep `apicms.ebms.vn` calls inside `worker/` and `scripts/` with browser `User-Agent`, never from client browsers.
- Keep Cloudflare Worker subrequests per `/api/buses?shard=N` invocation strictly `<= 28`.
- Follow `/Users/an/Documents/brand/theme/tokens.json` and `tasteful` / `house-lint` rules across all UI files.
