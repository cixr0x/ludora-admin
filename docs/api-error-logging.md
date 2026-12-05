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

## Activate Admin proxy tracing

1. Deploy the Admin API and UI with `LUDORA_TRUST_PROXY_REQUEST_ID` unset or false. The API accepts browser reports from both UI versions.
2. Install the checked-in Nginx files from the Admin checkout. On the public VM, follow the public repository's Nginx runbook.

   ```sh
   sudo install -D -m 0644 ops/nginx/ludora-api-trace-http.conf /etc/nginx/conf.d/ludora-api-trace.conf
   sudo install -D -m 0644 ops/nginx/ludora-api-trace-location.conf /etc/nginx/snippets/ludora-api-trace-location.conf
   sudo install -D -m 0644 ops/nginx/ludora-admin-api.conf /etc/nginx/snippets/ludora-admin-api.conf
   ```

3. Back up the active Admin site file. In its HTTPS server block, replace the inline `location /api/` with `include /etc/nginx/snippets/ludora-admin-api.conf;`. If Web Bot Auth routes are enabled, back up and refresh the existing `ludora-admin-web-bot-auth.conf` snippet from the checkout as well. Inspect `nginx -T` to preserve custom access logs and inherited response headers in the updated locations. The trace snippet includes the default combined access log.
4. Run `sudo nginx -t` and reload Nginx. Confirm that every location proxying to the Admin API replaces `X-Ludora-Request-Id`. Then set `LUDORA_TRUST_PROXY_REQUEST_ID=true` in `ludora-admin-service/.env` and restart the Admin service. To roll back, disable trust and restart the API before restoring any older proxy configuration that passes the header through.

The API trusts the generated ID only from a loopback peer when the flag is enabled. Production browsers read these headers same-origin. Cross-origin access to an individual proxy response requires its own applicable CORS headers.

## Inspect failures

```sh
# On the public VM
sudo journalctl -u ludora-service.service --since '1 hour ago' -o cat

# On the Admin VM
sudo journalctl -u ludora-admin-service.service --since '1 hour ago' -o cat

# On the Admin VM, search by the X-Request-Id response header
sudo journalctl -u ludora-admin-service.service --since today -o cat | grep -F '<request-id>'
# On either VM, find the corresponding Nginx proxy failure.
sudo journalctl -t ludora_api_error --since today -o cat | grep -F '<request-id>'
```

- `api_request_failed` records the HTTP method, route template when available, status, elapsed time, error code, and request ID. A server exception can add `errorSource`, `errorType`, `sourceLocation` relative to the service, `databaseStep`, `sqlState`, or an allowlisted transport code.
- `browser_api_request_failed` records an application area, the allowlisted `endpoint` template, method, `durationMs` from the start of the fetch, failure type, and status or request ID when available. Reports are best effort and can be lost while the browser or reporting API is offline. A body failure after HTTP 200 can carry a request ID even though the proxy and API recorded no HTTP failure. Store click beacons are visible through API-side logs when they reach the service.
- `outbound_api_request_failed` records provider, operation, and attempt with the status or failure type. Use `requestId` to correlate synchronous API requests, `runId` for Discovery operations, and `jobId` and `storeItemId` for continuous-update classifier requests. A provider request ID is included when available from CodexAPI.
- `nginx_api_request_failed` records the same request ID sent to the API and returned to the browser, plus method, status, upstream status, and `durationSeconds`. Start there when a browser report has an ID with a 502 or 504 and the API journal has no corresponding failure.

Structured records use allowlisted fields. Browser endpoint templates omit IDs, query strings, and request and response bodies. The reporters cap payloads at 1 KiB, with a budget of 10 submissions per client IP per minute and 120 across the service per minute. The Admin budget relies on its loopback-only API and Nginx overwriting `X-Real-IP` with the direct client address.
