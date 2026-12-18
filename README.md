# Repdoc Brave Browser

Brave on FlyNode, streamed with KasmVNC (same stack as kasmweb/firefox),
shared by the owner (remote view) and the assistant (CDP behind a token).

## Access

- Open the app URL: login form, any username + `VNC_PASSWORD` env, choose
  Mobile or Desktop view. Session cookie lasts 30 days.
- `/choose` switches Mobile/Desktop view later.
- KasmVNC itself uses a random internal password injected by the proxy,
  so there is no second/native password prompt.
- CDP: `https://<app>/cdp/json/list` with header `X-CDP-Token: <CDP_TOKEN>`.
  Without `CDP_TOKEN` set, CDP is closed.
- Secrets are set only through the FlyNode private env link, never in chat
  or in this repo.

## Persistence

FlyNode containers have no persistent volume, so the Brave profile
(`/data/profile`) is backed up encrypted (AES-256-GCM, key derived from
`CDP_TOKEN`) to the app's PostgreSQL database every 5 minutes, on idle
sleep and on shutdown, and restored on boot before Brave starts.
Logins (Cloudflare/Gmail/GSC), cookies and extensions stay in the profile.
`/healthz` reports the persistent boot count, whether a profile was
restored, and the last backup time. Changing `CDP_TOKEN` makes old
backups unreadable.

## Mobile / Desktop view

Mobile mode sets a 412x915 touch viewport with a mobile user agent and
resizes the window/framebuffer to phone shape; Desktop restores 1280x800.
KasmVNC scaling/quality/clipboard controls are in its own UI.

## CPU-light settings

Animations/smooth scrolling off (reduced-motion forced), renderer
processes limited, PulseAudio off, Brave Rewards/Wallet disabled, and
Brave is frozen (SIGSTOP) after 10 idle minutes with no viewer; any
request wakes it.
