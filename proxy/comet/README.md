# Comet (Self-Hosted Stream Provider)

Self-hosted [Comet](https://github.com/g0ldyy/comet) — a fast torrent/debrid search addon that speaks the same Stremio protocol as Torrentio, but runs on your own VPS with **independent scrapers**. No Cloudflare blocks, no rate limits, no peak-hour congestion, no dependency on the Torrentio API.

## Why

Torrentio (the public instance at `torrentio.strem.fun`) is frequently down, Cloudflare-blocked, or rate-limited — especially during evening peak hours. A self-hosted Comet instance on your VPS eliminates all three problems by using its own scrapers (Jackett + Zilean) instead of the Torrentio API:

| Problem | Public Torrentio | Self-hosted Comet |
|---------|------------------|-------------------|
| Cloudflare 403 blocks | Common (datacentre IPs flagged) | No Cloudflare — Jackett scrapes directly |
| Rate limiting | Public instance throttles all users | Private instance — you're the only user |
| Peak-hour congestion | Evening slowdowns (8 PM CET) | No shared load |
| Torrentio API dependency | Single point of failure | Independent — doesn't use Torrentio at all |

With `STREAM_PROVIDER=comet`, StreamVault queries Comet and Torrentio together on every lookup and merges the two lists. `auto` adds AIOStreams if it is configured. Torrentio is not a standby: it is called each time, and a failed provider is skipped while the others still return streams.

## How it works

```
StreamVault → Comet (self-hosted, VPS)              ← queried on every lookup
               ├─ Jackett (self-hosted scrapers)     ← 1337x, TPB, etc.
               └─ Zilean (DMM hashlist index)        ← pre-computed hashes
            ↘ Torrentio (public, via Tinyproxy)      ← queried alongside, merged
```

Comet speaks the standard Stremio addon protocol (`/stream/{type}/{id}.json` → `{ "streams": [...] }`), but encodes the debrid API key in a base64 config path segment (`/{b64config}/stream/...`) instead of Torrentio's `/realdebrid={key}/` prefix. StreamVault's `CometService` handles this transparently — `AvailableStreamsService` queries all configured providers in parallel and merges results.

### Scrapers

Comet is configured with two independent scrapers — **neither uses the Torrentio API**:

| Scraper | What it does | Setup required |
|---------|-------------|----------------|
| **Jackett** | Self-hosted indexer aggregator. Scrapes torrent sites directly (1337x, TPB, TorrentGalaxy, etc.). | Yes — get API key after first start, configure indexers at `:9117` |
| **Zilean** | DMM hashlist index. Uses pre-computed torrent hashes from DebridMediaManager. | No — public instance works out of the box |

## Files

| File | Purpose |
|------|---------|
| `docker-compose.yml` | Comet + Postgres + Jackett, healthchecks, persistent volumes |
| `overrides/` | Patched copies of Comet source files, bind-mounted read-only over the image |
| `.env.example` | Configuration template: admin password, bind address, scraper settings |
| `Caddyfile` | HTTPS reverse proxy (only needed for Stremio direct install) |

### Overrides

The files in `overrides/` are edited copies of Comet's own modules, mounted over the image at the paths listed in `docker-compose.yml`. Each one adds behaviour the upstream release does not have yet.

- `stremthru.py` scores episode-scoped file indices before filename-only matches.
- `torrentio.py` keeps the exact file line from the credential-free StremThru Torz source.
- `torrentsdb.py` keeps episode metadata until the upstream adapter carries it.
- `debrid_account_scraper.py` merges existing debrid cache state by exact hash before title-level filtering.

They are pinned to the image build. Mounted code that imports a name the image does not export dies at startup with `ImportError`, and `restart: unless-stopped` hides it as a restart loop, so compare every mounted file against the image's own copy after any image upgrade. The checks below catch it before it reaches the VPS:

```bash
docker run --rm --entrypoint python ghcr.io/g0ldyy/comet:latest -c 'import comet.api.app'
```

## Deploy on a VPS

### 1. Configure

```bash
cd proxy/comet
cp .env.example .env
```

Edit `.env` and set two values before the first start:

```bash
# Required. Compose refuses to start the stack while this is blank.
# Generate one with: openssl rand -hex 16
ADMIN_DASHBOARD_PASSWORD=your-strong-password

# The VPS's Tailscale address (run: tailscale ip -4), so StreamVault
# can reach Comet over the tailnet.
BIND_IP=100.x.x.x
```

Comet (port 8000) and Jackett (port 9117) are published on `BIND_IP` only. The default, `127.0.0.1`, keeps both reachable from the VPS itself and nowhere else. Do not set it to `0.0.0.0` or to the VPS's public address: Docker-published ports bypass host firewalls such as ufw, and Jackett's dashboard has no password until you set one, so anyone who finds port 9117 can read its API key.

### 2. Start (first boot — Jackett needs initialising)

```bash
docker compose up -d
```

Wait ~30 seconds for Jackett to initialise, then get its API key:

```bash
docker compose exec jackett bash -c "cat /config/Jackett/ServerConfig.json | jq -r .APIKey"
```

Add the API key to `.env`:

```bash
JACKETT_API_KEY=<the-key-from-above>
```

Restart Comet to pick up the key:

```bash
docker compose up -d
```

### 3. (Optional) Configure Jackett indexers

Jackett's dashboard is published on `BIND_IP`, not on the public interface. Reach it from your own computer through an SSH tunnel:

```bash
ssh -N -L 9117:127.0.0.1:9117 <user>@<vps>
```

If you changed `BIND_IP`, put that address in place of `127.0.0.1`. Then open `http://localhost:9117`. A device on the same tailnet can also open `http://<BIND_IP>:9117` directly once `BIND_IP` is the Tailscale address.

Set an admin password in the dashboard first, since Jackett starts without one. Jackett ships with several public indexers pre-configured. Add or remove indexers as desired. More indexers mean broader search coverage but slower scrapes.

You don't need to configure a debrid service in Jackett — Comet handles debrid resolution itself. Jackett only searches for torrents; Comet takes the results and checks the debrid cache.

### 4. Verify

Run these on the VPS. Replace `127.0.0.1` with the `BIND_IP` value from `.env` if you changed it.

```bash
# Comet health
curl http://127.0.0.1:8000/health
# → {"status":"ok"}

# Test stream search (should return streams via Jackett/Zilean)
curl -s 'http://127.0.0.1:8000/stream/movie/tt1375666.json' | python3 -m json.tool | head -20
```

If you get `"streams": []`, the scrapers are still indexing — wait a minute and try again. If still empty, check the Comet logs: `docker compose logs comet`.

### 5. Configure StreamVault

In StreamVault's `.env`:

```bash
# Comet instance URL. This must be the BIND_IP you set in Comet's .env.
COMET_URL=http://<vps-tailscale-ip>:8000

# Query every configured provider and merge the results
STREAM_PROVIDER=auto
```

Restart StreamVault. Every lookup now queries Comet (via Jackett + Zilean) and Torrentio in parallel and merges the two lists. Torrentio is still called each time, so a lookup takes as long as the slower of the two.

### 6. (Optional) Enable background scraper

Pre-caches popular content so first searches resolve instantly. Add to `.env`:

```bash
BACKGROUND_SCRAPER_ENABLED=True
BACKGROUND_SCRAPER_CONCURRENT_WORKERS=1
```

Increases RAM/CPU usage slightly but eliminates first-request delays.

## Privacy

When you access StreamVault through Tailscale (which you already use for the Tinyproxy), your home ISP sees **only encrypted WireGuard traffic** — they cannot see Comet, Jackett, torrent indexers, debrid traffic, or the content. All scraping and downloading happens on the VPS, not in your browser.

| What | Without Tailscale | With Tailscale |
|------|-------------------|----------------|
| Home ISP sees torrent scraping | ✅ (DNS/SNI) | ❌ (encrypted) |
| Home ISP sees debrid traffic | ✅ (SNI) | ❌ (encrypted) |
| Home ISP sees data volume | ✅ | ✅ (indistinguishable from VPN) |
| VPS provider sees scraping | N/A | ✅ (SNI to indexers) |
| VPS provider sees debrid traffic | N/A | ✅ (SNI + bandwidth) |

The VPS provider can see Comet's outbound scraping and debrid traffic (SNI reveals domains, bandwidth is visible), but cannot see the content (HTTPS encrypted). Data centre providers rarely act on traffic patterns — DMCA enforcement targets residential ISPs, not VPS traffic.

## STREAM_PROVIDER modes

| Value | Providers queried, in order | Use it for |
|-------|-----------------------------|------------|
| `torrentio` | Torrentio | Default, no Comet needed |
| `comet` | Comet, Torrentio | Comet alongside Torrentio |
| `aiostreams` | AIOStreams, Torrentio | An AIOStreams install alongside Torrentio |
| `auto` | AIOStreams (if configured), Comet (if configured), Torrentio | Recommended. Uses every provider you have configured |

Every provider in a row is queried in parallel on each lookup and the results are merged. There is no fallback step. The order only decides which copy of a duplicate stream is kept: the provider listed first wins.

## HTTPS (for Stremio direct installation)

Stremio requires HTTPS for non-local addon URLs. StreamVault can use HTTP over Tailscale — you only need HTTPS if you want to install Comet directly in the Stremio desktop app.

Add the `Caddyfile` to your existing Caddy setup:

```bash
# In your main Caddyfile, add:
import /path/to/proxy/comet/Caddyfile
```

Replace `comet.example.com` with your domain (DNS A record → VPS IP). Caddy handles TLS automatically.

The Caddyfile proxies to `localhost:8000`, which matches the default `BIND_IP`. If `BIND_IP` is a Tailscale address, change that line to the same address.

## Troubleshooting

**`{"status":"ok"}` but no streams** — Scrapers haven't indexed the content yet. First requests trigger a live scrape (5-10s via Jackett). Check `docker compose logs comet` for scraper errors. Verify the Jackett API key is set correctly in `.env`.

**Jackett API key not found** — Jackett hasn't finished initialising. Wait 30s and try again. If still failing, check `docker compose logs jackett`.

**Connection refused** — Comet or Jackett isn't running. Check `docker compose ps` and `docker compose logs comet`.

**StreamVault shows "Could not connect to Comet".** Comet is not reachable at `COMET_URL`. Verify both machines are on the same tailnet and that `BIND_IP` in Comet's `.env` is the VPS's Tailscale address. With the default `127.0.0.1`, Comet answers only on the VPS itself.

**Comet or Jackett is stopped after a reboot.** If `BIND_IP` is a Tailscale address, Docker can publish on it only while Tailscale is up. Check `docker compose ps`, and run `docker compose up -d` again once `tailscale status` shows the VPS online.

**Comet works but StreamVault ignores it** — Check `STREAM_PROVIDER` is set to `auto` or `comet` (not `torrentio`), and `COMET_URL` is set. Restart StreamVault after changing `.env`.

**Streams are slow on first search** — Normal. Jackett scrapes torrent sites live on first request. Subsequent searches are cached. Enable the background scraper to pre-cache popular content.

## Requirements

- A VPS with Docker + Docker Compose (same VPS as Tinyproxy works fine)
- ~512MB RAM (Comet + Postgres + Jackett)
- A RealDebrid or TorBox subscription (the same one StreamVault already uses)
- Tailscale (recommended for private access — hides all traffic from your home ISP)

## Resource usage

- **Comet + Postgres**: ~256MB RAM, minimal CPU
- **Jackett**: ~128MB RAM, CPU spikes during active scraping
- **Zilean**: no local resource (uses public instance)
- Background scraper adds ~50MB RAM when enabled
