# Install with Coolify

1. Create a Docker Compose resource from your checkout. Give the source integration read access, select the intended revision and use the root [docker-compose.yml](../docker-compose.yml). Build from the repository root, not just the Dockerfile: the Compose service also supplies storage and a health check.
2. Keep one replica and the named volume `fio_data` mounted at `/data`. An existing volume must be writable by `node` (UID 1000). Both gateways poll outbound. Leave domains and published ports empty. Do not mount the Docker socket.
3. Set `TZ` to an IANA zone such as `Europe/Lisbon` if the default `America/Sao_Paulo` is not appropriate. Keep runtime secrets out of build arguments. If you use `token_env`, make sure the named variable reaches the running container, not just the build.
4. Deploy, open the **fio** service terminal as `node`, and run `fio setup`. Follow [Get your first reply](../README.md#get-your-first-reply) from step 2. In this terminal, omit the host prefix `docker compose exec fio` from command examples.

The health check looks for the relay process. On a blank volume, check the logs for the initial configuration prompt rather than waiting for a healthy status to start setup. After saving, check for a skipped bot even if the container is healthy.

Reuse the same resource and volume for updates. Recreate the container after changing runtime environment variables. Avoid overlapping old and new pollers. See [operations](operations.md) before upgrading.
