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
# first time only: copy container-watchdog.env.example there as watchdog.env, fill in RESEND_API_KEY and ALERT_TO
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

## claude-readonly.sh

This gives Claude read-only access to prod without anyone unlocking a key. The key is
`~/.ssh/claude_prod_ed25519` on tyneside-build. It has no passphrase, so the restrictions sit on
the prod side, in andrew's `~/.ssh/authorized_keys`:

```
restrict,from="67.205.179.65",command="/home/andrew/bin/claude-readonly" ssh-ed25519 AAAA… claude-readonly@tyneside-build
```

- `from=` makes the key work only from tyneside-build.
- `restrict` turns off forwarding, a terminal and agent forwarding.
- `command=` sends every connection through this script, whatever command was asked for.

The script runs one command from its allowlist (`docker ps/inspect/logs`, `cat/grep/tail/jq` …)
and reads only files under its read roots. It never starts a shell. Environment values in
`docker inspect` come back redacted. Each request is logged on prod to
`~/.local/state/claude-readonly.log`.

To use it from tyneside-build: `ssh boxwood-mcp-ro 'docker ps'`. Changes to prod still go through
the passphrase-protected `boxwood-mcp` host.

To update the script: `scp host/claude-readonly.sh boxwood-mcp:bin/claude-readonly`. To revoke access,
delete the `claude-readonly@tyneside-build` line from prod's `authorized_keys`.
