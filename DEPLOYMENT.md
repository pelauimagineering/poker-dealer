# Deployment Guide

This guide covers running the Poker Dealer app in production: first the DigitalOcean App Platform deployment at `poker.pelau.com`, then a self-hosted Docker setup on a droplet.

The live app is built from the `main` branch of [pelauimagineering/poker-dealer](https://github.com/pelauimagineering/poker-dealer). Merging a pull request into `main` is what ships a change.

## What the app needs in production

- **HTTPS.** With `NODE_ENV=production` the login cookie is marked `Secure`, so logging in over plain HTTP does not stick. Browsers also refuse camera and microphone access on plain HTTP.
- **A built client.** The pages are a React bundle that `npm run build` writes to `public/app`. Without it every page answers "The poker client has not been built yet". The Dockerfile runs the build for you.
- **A seeded database.** `node scripts/init-db.js` creates the SQLite file and the player list. The Dockerfile runs this too.
- **Jitsi (8x8 JaaS) tokens, for video only.** The table works without them. A player with no token sees the video drawer explain that video is unavailable.

There are no passwords. Players log in by picking their name from a list, so anyone who can reach the site can sit down as any player. Share the URL only with your group.

## Environment variables

| Variable | Needed | Purpose |
| --- | --- | --- |
| `NODE_ENV` | Yes, `production` | Turns on the `Secure` login cookie and caches the client asset list |
| `PORT` | No (default `3000`) | Port the server listens on |
| `DATABASE_PATH` | No | SQLite file location. Default is `database/poker-dealer.db` |
| `RESET_PHRASE` | Recommended | Phrase a player types to reset the game. Write it in lower case: the app lower-cases what the player types before comparing. If unset, a default that is visible in the source code applies |
| `JWT_<USERNAME>` | For video | One 8x8 JaaS token per player, for example `JWT_GARY`. The name is the player's user name in upper case |
| `JWT_COMMUNITY` | For video | Token for the public `/community` display |

The current players are `gary`, `neave`, `harish`, `chris`, `tony`, `seymour`, `kerwin`, `wayne`, `dee`, `lorenzo`, `jb` and `evan`.

On startup the server logs `WARNING: Missing JWT env vars: ...` and lists every token it could not find. Check for that line after each deploy.

`SESSION_SECRET` appears in `docker-compose.yml` and older notes, but the app does not read it.

**Adding a player** takes one code change and one token: add them to `server/players.js` (the seed and the token lookup both read it), then sign their `JWT_<USERNAME>` with `npm run jaas -- sign --only <username>` and set it. Without the token the player can still play, without video.

### Video tokens

Each token is a JWT for the 8x8 JaaS app whose ID appears in `client/src/components/VideoRoom.jsx`: room `MMPPoker`, the player's display name, moderator rights, signed with RS256 by one of the app's API keys. `/community` gets its own token without moderator rights.

**The tokens issued in November 2025 expire on 2027-01-01.** Video stops for everyone that day until they are replaced.

#### Rotating them: `npm run jaas:rotate`

Between game nights, run:

```bash
npm run jaas:rotate
```

That one command:

1. Checks that `doctl` is installed and signed in, and says exactly how to fix it if not
2. Finds the poker app on your DigitalOcean account (and remembers it in `.jaas/config.env`)
3. Signs a new token for every player and `/community` (default 30 days)
4. Downloads the app's spec, swaps in the new tokens as encrypted secrets, and keeps every other setting and secret as it was
5. Asks before deploying, because **a redeploy ends any game in progress and logs everyone out**
6. Deploys, waits for it to finish, verifies the tokens it set, and hits `/api/health`

Then open the video drawer once to confirm. Options go after `--`, as with any npm script:

```bash
npm run jaas:rotate -- --dry-run          # sign and build the spec, deploy nothing
npm run jaas:rotate -- --expires 14d      # or 12h, 2027-03-01; default 30d
```

`--dry-run`, `--yes`, `--no-wait` and `--expires` also work without the `--`; the tool says when it picked one up that way. The first line of output always says whether this is a dry run. `npm run jaas -- help` lists every option.

Everything is signed locally with Node's built-in crypto. Keys, tokens and settings live in `.jaas/`, which is in `.gitignore` and `.dockerignore`, and the tool refuses a private key at any tracked path in the repository.

#### One-time setup

**doctl.** Install it (`brew install doctl` on macOS). Make a token at <https://cloud.digitalocean.com/account/api/tokens> (read and update on Apps is enough; the tool only lists, reads and updates apps), then:

```bash
doctl auth init --context poker      # paste the token when asked
echo 'JAAS_DO_CONTEXT=poker' >> .jaas/config.env
```

The tool always uses that saved login. It ignores `DIGITALOCEAN_ACCESS_TOKEN` in your shell, because a stale one there overrides doctl's saved login and fails with 401.

**Signing key.** Either make one locally:

```bash
npm run jaas -- keygen               # writes .jaas/private.pem (mode 600) and .jaas/public.pem
```

and upload `.jaas/public.pem` in the JaaS console (<https://jaas.8x8.vc>) under **API Keys → Add API key**, or let the console generate a key pair and save its private key as `.jaas/private.pem`. (`JAAS_PRIVATE_KEY_FILE` or `--key-file` can point anywhere else; `JAAS_PRIVATE_KEY` may hold the PEM itself.) Then record the key ID the console shows:

```bash
echo 'JAAS_KID=<key id>' >> .jaas/config.env
```

A finished `.jaas/config.env` looks like this. `JAAS_EXPIRES` is optional and sets your usual expiry:

```env
JAAS_KID=<key id>
JAAS_DO_CONTEXT=poker
JAAS_DO_APP_ID=<saved by the first rotate>
JAAS_EXPIRES=30d
```

#### Other commands

- `npm run jaas -- check` shows each token's user, room, key and expiry. It reads `.jaas/tokens.env` (written by every rotation), or `.env` if that is missing. Give it another file (`check path/to/file`), pipe tokens in (`pbpaste | npm run jaas -- check -`), or use `--from-env`. `--public-key .jaas/public.pem` verifies signatures. DigitalOcean does not show encrypted values again, so `.jaas/tokens.env` is your record of what is live.
- `npm run jaas -- sign` signs without deploying. `--only gary,evan` signs a subset; `--do-spec <spec.json>` patches a spec you downloaded yourself.
- Without doctl, paste the values from `.jaas/tokens.env` into the dashboard (Settings → App-Level Environment Variables → Edit, keep **Encrypt** ticked) and save.

Shorter expiry limits the damage of a leaked token, but JaaS has no per-token revocation. To cut off every outstanding token at once, move the old key aside, `keygen` a new one, upload it, update `JAAS_KID`, rotate, then delete the old API key in the console.

For the self-hosted Docker setup, copy the lines into `.env` and run `docker-compose up -d`.

## DigitalOcean App Platform (production)

The live app runs on DigitalOcean App Platform and deploys from the `main` branch of this repository. Its build and run settings are kept in the DigitalOcean dashboard, not in this repository.

What the platform has to do, however it is configured:

- Install dependencies, run `npm run build`, run `node scripts/init-db.js`, then start `node server/index.js`. Building from the `Dockerfile` does all four
- Route HTTP to port `3000`
- Use `/api/health` as the health check

Set the environment variables from the table above under the app's **Settings → App-Level Environment Variables**, and mark the tokens as encrypted. `docker-compose.yml` is not used on App Platform, so nothing in that file affects production.

HTTPS and the certificate for the custom domain are handled by the platform.

**The filesystem is temporary.** Every deploy or restart starts from a freshly seeded database: a game in progress, everyone's login and any edited display names are gone, and the seeded players are back. Deploy between game nights, not during one.

To deploy, merge to `main`, or use **Actions → Deploy** in the dashboard. Then:

1. Open **Runtime Logs** and confirm there is no `Missing JWT env vars` warning
2. Load `https://poker.pelau.com/api/health` and expect `{"status":"ok",...}`
3. Log in as one player and open the video drawer

## Self-hosted with Docker (droplet)

Use this to run the app on your own server. The database is kept in a Docker volume, so it survives restarts and updates.

### Prerequisites

- An Ubuntu LTS server with SSH access
- A domain name pointed at the server (needed for HTTPS)
- 8x8 JaaS tokens if you want video

### Step 1: Install Docker

```bash
ssh root@your_server_ip
apt update && apt upgrade -y

curl -fsSL https://get.docker.com -o get-docker.sh
sh get-docker.sh

docker --version
docker compose version
```

This guide uses `docker compose` (with a space). The older standalone `docker-compose` command is no longer maintained.

### Step 2: Get the code and configure it

```bash
git clone https://github.com/pelauimagineering/poker-dealer.git /opt/poker-dealer
cd /opt/poker-dealer
```

Create `.env`. There is no `.env.example` in the repository:
```bash
nano .env
chmod 600 .env
```

```env
RESET_PHRASE=<choose-your-own-phrase-in-lower-case>

JWT_GARY=<token>
JWT_NEAVE=<token>
JWT_HARISH=<token>
JWT_CHRIS=<token>
JWT_TONY=<token>
JWT_SEYMOUR=<token>
JWT_KERWIN=<token>
JWT_WAYNE=<token>
JWT_DEE=<token>
JWT_LORENZO=<token>
JWT_JB=<token>
JWT_EVAN=<token>

JWT_COMMUNITY=<token>
```

`PORT`, `NODE_ENV` and `DATABASE_PATH` are already set by `docker-compose.yml`. Never commit `.env`; it is listed in `.gitignore` and `.dockerignore`.

Create `docker-compose.override.yml` next to `docker-compose.yml`. Compose picks it up automatically:
```yaml
services:
  poker-dealer:
    # Pass everything in .env (the tokens and RESET_PHRASE) to the app
    env_file: .env
    # Only listen on localhost; Nginx is the public entry point
    ports: !override
      - "127.0.0.1:3000:3000"
```

Why this file is needed:

- `docker-compose.yml` passes only `NODE_ENV`, `PORT`, `SESSION_SECRET` and `DATABASE_PATH` to the container, and `.env` is not copied into the image. Without `env_file` the app runs, with no video and the default reset phrase.
- Docker publishes ports straight through the firewall, bypassing UFW. Without the `ports` line, port 3000 is reachable from the internet. `!override` needs Docker Compose 2.24 or newer.

### Step 3: Build and run

```bash
docker compose build
docker compose up -d
```

The image build compiles the client and creates the seeded database, and the first start copies that database into the `poker-dealer-data` volume. You do not need to initialize the database by hand on a new install.

Check that it is running:
```bash
docker compose ps
docker compose logs --tail 50
curl http://localhost:3000/api/health
```

The health check should return `{"status":"ok",...}`, and the logs should not contain the `Missing JWT env vars` warning.

### Step 4: Firewall

```bash
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
```

### Step 5: Nginx reverse proxy

```bash
apt install nginx -y
nano /etc/nginx/sites-available/poker-dealer
```

The app opens its WebSocket on the site root, so one `location /` block with the upgrade headers covers both pages and WebSocket traffic:
```nginx
server {
    listen 80;
    server_name your_domain.com;  # Replace with your domain

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
    }
}
```

```bash
ln -s /etc/nginx/sites-available/poker-dealer /etc/nginx/sites-enabled/
nginx -t
systemctl restart nginx
```

### Step 6: SSL with Let's Encrypt (required)

```bash
apt install certbot python3-certbot-nginx -y
certbot --nginx -d your_domain.com
```

Certbot configures Nginx for HTTPS and sets up renewal. Test renewal with:
```bash
certbot renew --dry-run
```

### Step 7: Check it

- Players: `https://your_domain.com`
- Shared TV display (no login): `https://your_domain.com/community`

Log in as one player and confirm the table loads before game night.

### Maintenance

View logs:
```bash
docker compose logs -f
```

Restart:
```bash
docker compose restart
```

Players can also clear the table and log everyone out from inside the app; it asks for `RESET_PHRASE`.

Update:
```bash
cd /opt/poker-dealer
git pull
docker compose build
docker compose up -d

# Apply database changes to the existing database
docker compose exec poker-dealer node scripts/init-db.js
docker compose restart
```

Do not skip the `init-db.js` step. The database lives in a volume that survives updates, so new columns and newly added players only reach it when this script runs. It is safe to run repeatedly: it adds what is missing and leaves existing players, sessions and game state alone.

Back up the database. The container does not include the `sqlite3` command-line tool, so copy the file while the app is stopped:
```bash
docker compose stop
docker cp poker-dealer:/app/database/poker-dealer.db ./backup-$(date +%Y%m%d).db
docker compose start
```

Restore the database:
```bash
docker compose stop

# Copy the backup into the container
docker cp backup.db poker-dealer:/app/database/poker-dealer.db

# Hand the file back to the app's user, otherwise the database is read-only
docker compose run --rm --no-deps --user root --entrypoint chown poker-dealer node:node /app/database/poker-dealer.db

docker compose start
```

## Without Docker

Install a current Node.js LTS release (the app needs Node 18 or newer; Node 18 itself is end-of-life), then:

```bash
git clone https://github.com/pelauimagineering/poker-dealer.git /opt/poker-dealer
cd /opt/poker-dealer
npm install
npm run build
npm run db:init
```

`npm install` needs the development dependencies, because the client build uses them.

Create `.env` as in Step 2 and add:
```env
PORT=3000
NODE_ENV=production
```

Run it under a process manager, for example PM2:
```bash
npm install -g pm2
pm2 start server/index.js --name poker-dealer
pm2 save
pm2 startup
```

Then set up the firewall, Nginx and SSL as in Steps 4 to 6. To update, run `git pull`, `npm install`, `npm run build`, `npm run db:init` and `pm2 restart poker-dealer`.

## Monitoring

The health check endpoint is `/api/health`. Docker runs it itself; `docker compose ps` shows the result. Point an uptime monitor (UptimeRobot, Pingdom, DigitalOcean Monitoring) at the same URL.

```bash
docker stats poker-dealer
```

## Security checklist

1. **Keep the URL private**: there are no passwords
2. **Use HTTPS**: login does not work without it in production
3. **Set `RESET_PHRASE`**: otherwise the default phrase from the source code applies
4. **Protect the tokens**: encrypted variables on App Platform, `chmod 600 .env` on a server
5. **Self-hosted**: open only ports 80 and 443, keep port 3000 bound to localhost, and back up the database

## Troubleshooting

### "The poker client has not been built yet"
Run `npm run build`, or rebuild the Docker image.

### Video is unavailable for a player
- Their `JWT_<USERNAME>` is missing. Check the startup logs for `Missing JWT env vars`
- Docker: confirm `docker-compose.override.yml` exists and contains `env_file: .env`, then run `docker compose up -d`
- If the variable is set and video is still unavailable, the player has no entry in `server/jwt-config.js`

### Login returns to the login page
The site is being used over plain HTTP, or the certificate is invalid. In production the login cookie is only sent over HTTPS.

### Everyone was logged out and the game is gone
On App Platform this happens on every deploy or restart, because the filesystem is temporary.

### WebSocket connection fails
- Ensure the Nginx `location /` block has the `Upgrade` and `Connection` headers
- Check firewall rules and the SSL certificate

### Game state stops saving after an update (self-hosted)
Run the `init-db.js` step from the update procedure; the database is missing columns added in a newer version.

### Database locked or read-only errors (self-hosted)
```bash
docker compose down
docker compose up -d
```
If the error started after a restore, re-run the `chown` step from the restore procedure.

### Container won't start
```bash
docker compose logs
docker compose ps
```

## Scaling

The app keeps one game in memory in one process, backed by one SQLite file. It is built for a single table of friends: run exactly one instance. It cannot be run as multiple instances behind a load balancer without code changes.
