# PickaSticka

PickaSticka is a small self-hosted sticker and GIF hub. Add images by upload, drag and drop, clipboard paste, zip import, or straight from the web, then click any sticker to copy it into Teams, Discord, or wherever else chaos is required.

## Features

- Library grid sorted by how often each sticker is copied, with newest and name sorting and a still/GIF filter
- Search by name or by what a sticker looks like ("cat", "thumbs up", "man in a suit")
- JPEG, PNG, GIF, and WEBP uploads, zip bulk import, clipboard paste, drag and drop anywhere
- GIFs show a still frame in the grid and play when hovered
- Discover: a feed of stickers and GIFs from the web that refreshes daily, ranked by how well they fit your library, with web search and one-click add to library
- Rename, delete, download, copy link, and find similar stickers
- Light and dark themes
- Defaults to port `6767`, works behind a Cloudflare Tunnel

## How copying works

Still stickers are copied to the clipboard as an image. Browsers cannot put an animated GIF on the clipboard as an image, so GIFs are copied as a link (plus an HTML image tag), which chat apps unfurl into the animation. The sticker's detail view also offers "Copy still frame" and "Download".

## Smart search

Look-based search runs a CLIP model locally on the CPU. Nothing leaves the server. The model (about 150 MB) is downloaded from Hugging Face into `data/models` the first time the server starts, and every sticker is indexed in the background (roughly 25 ms per sticker). Expect around 400 MB of memory use once the model is loaded.

Set `PICKASTICKA_SMART_SEARCH=off` to disable it. Name search keeps working.

## Discover sources

| Source | Needs | Provides |
| --- | --- | --- |
| Google Noto animated emoji | nothing | Animated emoji, always available |
| GIPHY | `GIPHY_API_KEY` | Trending and searchable stickers and GIFs |
| KLIPY | `KLIPY_API_KEY` | Trending and searchable stickers and GIFs |

Keys are free: [developers.giphy.com](https://developers.giphy.com/) or [partner.klipy.com](https://partner.klipy.com/). Set one or both and restart the service. Check each provider's terms before using a key: both restrict storing copies of their media, and KLIPY's standard terms expect requests to come from the user's device rather than a server.

`PICKASTICKA_DISCOVER_RATING` sets the content rating for both (`g`, `pg`, `pg-13`, `r`; default `pg-13`).

## Local development

```bash
npm install
npm run dev
npm test
```

Open `http://localhost:6767`.

## Production setup

These instructions assume the repo is cloned to `/opt/pickasticka`.

```bash
sudo useradd --system --home /opt/pickasticka --shell /usr/sbin/nologin pickasticka
sudo mkdir -p /opt/pickasticka
sudo chown -R pickasticka:pickasticka /opt/pickasticka
cd /opt/pickasticka
ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev
sudo cp systemd/pickasticka.service /etc/systemd/system/pickasticka.service
sudo systemctl daemon-reload
sudo systemctl enable --now pickasticka
```

`ONNXRUNTIME_NODE_INSTALL=skip` stops the install from downloading GPU libraries the app never uses.

Optional settings go in `/etc/pickasticka.env`, which the service reads if it exists:

```ini
GIPHY_API_KEY=your-key
KLIPY_API_KEY=your-key
```

The app listens on `0.0.0.0:6767`. It has no login of its own, and anyone who can reach it can add and delete stickers, so put an access policy in front of it if it is exposed to the internet.

## Redeploy

```bash
sudo scripts/redeploy.sh
```

The redeploy script runs `git pull --ff-only`, `npm ci --omit=dev`, and `systemctl restart pickasticka`. Copy `systemd/pickasticka.service` over again if the unit file changed.

## Cloudflare Tunnel

Point your tunnel service at `http://localhost:6767`. No special app configuration is required.

## Data

Everything lives under `data/` by default:

- Stickers: `data/stickers`
- Thumbnails and hover previews: `data/thumbs`
- Search model cache: `data/models`
- SQLite database: `data/pickasticka.sqlite`

Override these with `PICKASTICKA_DATA_DIR`, `PICKASTICKA_STICKER_DIR`, `PICKASTICKA_THUMB_DIR`, `PICKASTICKA_MODEL_DIR`, and `PICKASTICKA_DB_PATH`.
