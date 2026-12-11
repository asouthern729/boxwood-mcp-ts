# Prod host files

These files are installed on the prod droplet (`boxwood-mcp`), not shipped in the image.

## container-watchdog.sh

Runs every minute from andrew's crontab. It emails when a container is missing, stopped,
restarting, unhealthy, failing its `/healthz`, or "running" with no process behind it. It also
emails when Docker doesn't answer or the disk passes 90%. After 5 failed minutes it restarts the
container once, then emails again on recovery. See the header of the script for the details.

Install or update it:

```sh
scp host/container-watchdog.sh boxwood-mcp:~/boxwood-watchdog/container-watchdog.sh
ssh boxwood-mcp
chmod +x ~/boxwood-watchdog/container-watchdog.sh
mkdir -p ~/.config/boxwood-watchdog
# first time only: copy container-watchdog.env.example there as watchdog.env, fill in RESEND_API_KEY
chmod 600 ~/.config/boxwood-watchdog/watchdog.env
~/boxwood-watchdog/container-watchdog.sh --test   # sends a test email
( crontab -l; echo '* * * * * /home/andrew/boxwood-watchdog/container-watchdog.sh' ) | crontab -
```

The watchdog keeps its own log in `~/.local/state/boxwood-watchdog/watchdog.log`.

## needrestart-boxwood.conf

This stops unattended upgrades from restarting containerd, Docker, or Postgres. That restart is what
caused the 2026-12-10 outage. Install it as root:

```sh
sudo install -m 644 needrestart-boxwood.conf /etc/needrestart/conf.d/50-boxwood.conf
```

After that, libc and similar upgrades leave those three services running on the old libraries until
they're restarted. Restart them or reboot in a quiet window, for example after hours with
`sudo needrestart -r a`, or with a reboot when a kernel update is pending anyway. Check what's
waiting with `sudo needrestart -b`.
