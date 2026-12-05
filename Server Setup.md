# Server Setup Guide

Whacky Dub needs a public URL so remote players can connect to your server. This guide covers different ways to expose your local server (running on `localhost:3000`) to the internet.

## How It Works

The game server runs on your machine at `localhost:3000`. Players need a URL they can open in their browser to join your game. That URL must point to your server through some kind of tunnel, proxy, or port forwarding.

**In the game's Network Settings, you enter this public URL.** The game then generates player join links like `https://your-url.com/player/` that you share with players.

**Important:** The URL you enter must serve on port 80 or 443 (standard HTTPS). If your tunnel uses a non-standard port (e.g., `https://abc.ngrok.io:54321`), players may have trouble connecting. Most tunnel services handle this automatically.

**Note:** The Whacky Dub desktop app can set up Method 1 (Cloudflare Tunnel) for you via its Network/Tunnel setup wizard. The manual steps below are for reference or for running the bare Node server.

---

## Method 1: Cloudflare Tunnel (Recommended)

**Best for:** Most users. Free, stable, secure, no open ports on your router.

**Cost:** Free (tunnel) + ~$10/year (domain name)

**Requirements:**
- A Cloudflare account (free)
- A domain name (purchased from any registrar — Namecheap, Cloudflare Registrar, GoDaddy, etc.)
- Domain must use Cloudflare nameservers (you change this at your registrar)

### Setup

**Step 1: Install cloudflared**

```powershell
winget install cloudflare.cloudflared
```

Or download from: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/

**Step 2: Authenticate with your Cloudflare account**

```powershell
cloudflared tunnel login
```

This opens a browser. Select the domain you want to use.

**Step 3: Create a named tunnel**

```powershell
cloudflared tunnel create whacky-dub
```

This generates a tunnel ID and saves credentials to `~/.cloudflared/<TUNNEL-ID>.json`.

**Step 4: Configure the tunnel**

Create a config file at `~/.cloudflared/config.yml`:

```yaml
tunnel: <TUNNEL-ID>
credentials-file: C:\Users\<YOU>\.cloudflared\<TUNNEL-ID>.json

ingress:
  - hostname: game.yourdomain.com
    service: http://localhost:3000
  - service: http_status:404
```

Replace `<TUNNEL-ID>`, `<YOU>`, and `game.yourdomain.com` with your actual values.

**Step 5: Route DNS**

```powershell
cloudflared tunnel route dns whacky-dub game.yourdomain.com
```

This creates a CNAME record pointing `game.yourdomain.com` to your tunnel.

**Step 6: Run the tunnel**

```powershell
cloudflared tunnel run whacky-dub
```

Your server is now accessible at `https://game.yourdomain.com`.

**Step 7: Configure the game**

In Whacky Dub's Network Settings, enter: `https://game.yourdomain.com`

### Running as a Windows Service (Optional)

To have the tunnel start automatically with Windows:

```powershell
cloudflared service install
```

### Notes

- WebSocket connections work out of the box — no special configuration needed
- HTTPS is automatic (Cloudflare manages the certificate)
- Your home IP address is not exposed
- DDoS protection is included on the free plan
- The tunnel must be running whenever you want players to connect

---

## Method 2: ngrok

**Best for:** Quick testing and demos. Not recommended for regular use.

**Cost:** Free (with limitations) or ~$8/month for paid

**Limitations on free tier:**
- 1 GB data transfer per month
- URL changes every restart
- Warning page shown to visitors
- No custom domain

### Setup

**Step 1: Install ngrok**

```powershell
winget install ngrok.ngrok
```

Or download from: https://ngrok.com/download

**Step 2: Create a free account and get your authtoken**

Sign up at https://dashboard.ngrok.com/signup, then copy your authtoken from https://dashboard.ngrok.com/get-started/your-authtoken

**Step 3: Configure your authtoken**

```powershell
ngrok config add-authtoken "YOUR_AUTHTOKEN"
```

**Step 4: Expose port 3000**

```powershell
ngrok http 3000
```

This gives you a URL like `https://abc123.ngrok-free.app`.

**Step 5: Configure the game**

Paste the ngrok URL into Whacky Dub's Network Settings.

### Notes

- The free URL changes every time you restart ngrok — you'll need to update the game's settings each time
- Free tier shows an interstitial warning page to visitors
- WebSocket connections work without any special flags
- The ngrok web inspector at `http://localhost:4040` is useful for debugging

---

## Method 3: Tailscale Funnel

**Best for:** Free alternative to Cloudflare Tunnel. Good if you already use Tailscale.

**Cost:** Free (up to 100 devices)

**Requirements:**
- A Tailscale account (free)
- Tailscale client installed

### Setup

**Step 1: Install Tailscale**

Download from: https://tailscale.com/download

Log in and authorize your device.

**Step 2: Enable HTTPS certificates**

In the Tailscale Admin Console (https://login.tailscale.com/admin/dns), enable HTTPS certificates.

**Step 3: Enable Funnel in your ACL policy**

In the Admin Console → Access Controls, add:

```json
{
  "nodeAttrs": [
    {
      "target": ["autogroup:member"],
      "attr": ["funnel"]
    }
  ]
}
```

**Step 4: Expose port 3000**

Run as Administrator:

```powershell
tailscale funnel 3000
```

This gives you a URL like `https://your-machine-name.tailnet-name.ts.net`.

**Step 5: Configure the game**

Paste the Tailscale URL into Whacky Dub's Network Settings.

### Notes

- The URL includes your machine name and tailnet name — it's stable unless you rename them
- Free tier, no bandwidth limits
- Automatic HTTPS
- Requires Tailscale client to be running
- WebSocket support is mostly solid

---

## Method 4: Port Forwarding + Dynamic DNS

**Best for:** Advanced users who want the lowest latency and full control. Requires a static public IP or DDNS.

**Cost:** Free (DDNS) or $5-15/month (static IP from ISP)

**Risk:** Your home IP address is directly exposed. Consider the security implications.

### Prerequisites Check: CGNAT

Some ISPs use Carrier-Grade NAT (CGNAT), which prevents port forwarding from working. Check your router's WAN/Internet IP address. If it starts with `10.x.x.x`, `100.64.x`, or `192.0.0.x`, you're behind CGNAT and this method won't work.

### Setup

**Step 1: Set a static local IP for your machine**

Windows Settings → Network → Ethernet/WiFi → Properties → IPv4:
- Set a static IP outside your router's DHCP range (e.g., `192.168.1.100`)

**Step 2: Configure port forwarding on your router**

Access your router's admin page (usually `192.168.1.1`):
- Find "Port Forwarding" or "NAT Forwarding"
- Add a rule:
  - External Port: `3000`
  - Internal IP: Your machine's static IP (e.g., `192.168.1.100`)
  - Internal Port: `3000`
  - Protocol: TCP

**Step 3: Set up Dynamic DNS (DDNS)**

If you don't have a static public IP, you need DDNS so your hostname always points to your current IP.

Free DDNS options:
- **DuckDNS** (https://duckdns.org) — truly free, no domain needed, just a subdomain
- **No-IP** (https://noip.com) — free hostname, requires monthly confirmation

For DuckDNS:
1. Go to duckdns.org, sign in with GitHub/Google
2. Create a domain: `mygame.duckdns.org`
3. Note your token

**Step 4: Install a DDNS update client**

Many routers have built-in DDNS support (Router admin → Advanced → Dynamic DNS). If yours doesn't, run `ddclient` as a background service on your machine.

**Step 5: Set up HTTPS**

Players need HTTPS to access their microphone in the browser. You have options:

- **Easiest:** Put Cloudflare in front of your DDNS as a proxy (free). Change your DDNS to point to your IP, then add the domain to Cloudflare and enable the proxy. Cloudflare handles HTTPS automatically.

- **Manual:** Use Caddy or nginx with Let's Encrypt on your machine. More complex but gives you full control.

**Step 6: Configure the game**

Enter your HTTPS URL in the game's Network Settings (e.g., `https://mygame.duckdns.org` or `https://game.yourdomain.com`).

### Notes

- Direct connection = lowest latency
- No third-party dependency for tunneling
- But: your home IP is exposed, no DDoS protection, you manage your own SSL

---

## Method 5: VPS + Reverse Proxy

**Best for:** Power users who want a production-grade setup with full control.

**Cost:** $4-6/month (VPS) + ~$10/year (domain)

**Requirements:**
- A VPS (DigitalOcean, Hetzner, Vultr, etc.)
- A domain name
- SSH access to the VPS

### Setup

**Step 1: Provision a VPS**

- Hetzner CX22 (2 vCPU, 4GB): ~€4.50/month
- DigitalOcean Droplet (1 vCPU, 1GB): $4/month
- Ubuntu 22.04 or 24.04 LTS

**Step 2: Install Caddy on the VPS**

Caddy is the easiest option — it auto-provisions SSL:

```bash
ssh root@YOUR_VPS_IP

# Install Caddy
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install caddy
```

**Step 3: Set up a reverse SSH tunnel**

On your Windows machine, create a tunnel so the VPS can reach your local server:

```powershell
ssh -R 3000:localhost:3000 root@YOUR_VPS_IP
```

To keep this tunnel alive, use `autossh` or set it up as a Windows service.

**Step 4: Configure Caddy**

Edit `/etc/caddy/Caddyfile`:

```
game.yourdomain.com {
    reverse_proxy localhost:3000
}
```

Restart Caddy:

```bash
sudo systemctl restart caddy
```

Caddy automatically provisions an SSL certificate via Let's Encrypt.

**Step 5: Configure the game**

Enter `https://game.yourdomain.com` in Whacky Dub's Network Settings.

### Alternative: nginx

If you prefer nginx:

```bash
sudo apt install nginx certbot python3-certbot-nginx
```

`/etc/nginx/sites-available/game`:

```nginx
server {
    listen 80;
    server_name game.yourdomain.com;

    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/game /etc/nginx/sites-enabled/
sudo certbot --nginx -d game.yourdomain.com
sudo systemctl restart nginx
```

### Notes

- Full control over your infrastructure
- Professional URL
- Best performance (direct server, no tunnel overhead)
- Requires managing a VPS (updates, security)
- If your Windows machine goes offline, the VPS has nothing to proxy to

---

## Troubleshooting

### "Players can't connect"

1. **Is your tunnel/proxy running?** Check that the service is active.
2. **Is the URL correct?** Make sure it includes `https://` and doesn't have a trailing slash.
3. **Is the game server running?** Open `http://localhost:3000/player/` in a browser on your machine.
4. **Firewall?** Check that Windows Firewall isn't blocking connections on port 3000.

### "Players see a blank page or error"

1. **Port mismatch?** Your tunnel must point to port 3000 (the player-facing server), not 3001 (the host dashboard).
2. **HTTPS required?** Browsers block microphone access on non-HTTPS pages. Your public URL must be HTTPS.

### "Socket.io connection fails"

1. **WebSocket support?** Make sure your tunnel/proxy supports WebSocket upgrades. Cloudflare Tunnel, ngrok, and Tailscale all support this by default.
2. **Timeout?** Some proxies have short timeouts. Cloudflare Tunnel works well for long-running connections.

### "Audio recordings fail to upload"

1. **File size limits?** Some proxies have upload size limits. Cloudflare free tier allows 100MB uploads, which is plenty.
2. **Timeout?** Large recordings may take time to upload. The game handles retries automatically.

### Testing Locally

You can always test the player experience locally by opening `http://localhost:3000/player/` in a browser. This works without any tunnel setup — it's just for testing on the same machine.
