# API error logs

The public API (`ludora-service.service`) and Admin API (`ludora-admin-service.service`) write JSON records to the systemd journal on their respective VMs. During local development, look for the same records in the service terminal.

## Persist the journal

Apply the [retention drop-in](../ops/journald/60-ludora-retention.conf) on each VM. On the public VM, copy the reviewed file from the Admin repository if that checkout is unavailable. Run the following from the directory containing the file.

```sh
sudo install -D -m 0644 60-ludora-retention.conf /etc/systemd/journald.conf.d/60-ludora-retention.conf
sudo systemctl restart systemd-journald.service
sudo journalctl --flush
sudo systemd-analyze cat-config systemd/journald.conf
sudo journalctl --disk-usage
```

These settings apply to the whole VM journal. It persists under `/var/log/journal` with a 14-day retention target and a 256 MiB disk budget. The journal may rotate out older records sooner when volume reaches the disk limit.

## Inspect failures

```sh
# On the public VM
sudo journalctl -u ludora-service.service --since '1 hour ago' -o cat

# On the Admin VM
sudo journalctl -u ludora-admin-service.service --since '1 hour ago' -o cat

# On the Admin VM, search by the X-Request-Id response header
sudo journalctl -u ludora-admin-service.service --since today -o cat | grep -F '<request-id>'
```

- `api_request_failed` records the HTTP method, route template when available, status, elapsed time, error code, and request ID. The `X-Request-Id` response header uses the same ID. Expected client errors carry `warn` and server errors carry `error`.
- `browser_api_request_failed` records an application area, method, failure type, and status or request ID when available. Reports are best effort and can be lost while the browser or reporting API is offline. Store click beacons are visible through API-side logs when they reach the service.
- `outbound_api_request_failed` records provider, operation, and attempt with the status or failure type. Use `requestId` to correlate synchronous API requests, `runId` for Discovery operations, and `jobId` and `storeItemId` for continuous-update classifier requests. A provider request ID is included when available from CodexAPI.

New structured records use allowlisted fields. In particular, browser reports carry application areas in place of URLs and omit request and response bodies. The reporters cap payloads at 1 KiB, with a budget of 10 submissions per client IP per minute and 120 across the service per minute. The Admin budget relies on its loopback-only API and nginx overwriting `X-Real-IP` with the direct client address.
