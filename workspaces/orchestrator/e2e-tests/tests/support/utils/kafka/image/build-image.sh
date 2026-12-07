#!/usr/bin/env bash
#
# Build the Kafka + OpenSSL 3.5.x / Java 25 image used by the orchestrator
# PQC TLS lane, and optionally push it to a registry.
#
# Usage:
#   ./build-image.sh [--push] [--tag <image>] [--platform <platform>]
#
# Examples:
#   ./build-image.sh
#   ./build-image.sh --push --tag quay.io/redhat-developer/rhdh-e2e-kafka-pq:1.0
#
# The Kafka tarball is downloaded into this directory if it is not present and
# is not committed; keep it out of git.
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${SCRIPT_DIR}"

KAFKA_VERSION="${KAFKA_VERSION:-3.9.0}"
SCALA_VERSION="${SCALA_VERSION:-2.13}"
TARBALL="kafka_${SCALA_VERSION}-${KAFKA_VERSION}.tgz"
DOWNLOAD_URL="https://archive.apache.org/dist/kafka/${KAFKA_VERSION}/${TARBALL}"

TAG="quay.io/aandriienko/kafka-ubi10.2:latest"
PLATFORM="linux/amd64"
DO_PUSH=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --push)
      DO_PUSH=true
      shift
      ;;
    --tag)
      TAG="$2"
      shift 2
      ;;
    --platform)
      PLATFORM="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--push] [--tag <image>] [--platform <platform>]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

echo "==> Checking Kafka tarball (${TARBALL})..."
if [[ ! -f "${TARBALL}" ]]; then
  echo "==> Downloading Kafka ${KAFKA_VERSION} from Apache archive..."
  # -L follows redirects, so pin the protocol: a redirect cannot downgrade to
  # http, and -f makes an HTTP error fail the script instead of writing a
  # truncated tarball.
  curl -f -C - -L \
    --proto '=https' \
    --tlsv1.2 \
    --retry 5 --retry-delay 3 \
    "${DOWNLOAD_URL}" -o "${TARBALL}"
else
  echo "==> Tarball already present: ${TARBALL}"
fi

echo "==> Building image ${TAG} (platform: ${PLATFORM})..."
docker buildx build \
  --load \
  --platform "${PLATFORM}" \
  -t "${TAG}" \
  -f Containerfile \
  .

echo "==> Image ID (manifest digest to pin in kafka/constants.ts):"
docker image inspect "${TAG}" --format '{{.Id}}'

if [[ "${DO_PUSH}" == "true" ]]; then
  echo "==> Pushing ${TAG}..."
  docker push "${TAG}"
  echo "==> Pushed: ${TAG}"
else
  echo "==> Not pushed. Pass --push to publish the image."
fi
