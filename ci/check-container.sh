#!/usr/bin/env bash
# Run real SQL from a Linux harness, including Docker Desktop/Colima hosts.
# Containers share the VM's host network; no fixture ports are published.
set -euo pipefail
IMAGE="${1:?usage: check-container.sh IMAGE [SERVICE]}"
SERVICE="${2:-all}"
HARNESS="${HOSTED_HARNESS_IMAGE:-vgi-cloudflare-hosted-test:local}"
docker build -f ci/Dockerfile.hosted -t "$HARNESS" .
docker run --rm --network host -v /var/run/docker.sock:/var/run/docker.sock \
  "$HARNESS" --image "$IMAGE" --service "$SERVICE"
