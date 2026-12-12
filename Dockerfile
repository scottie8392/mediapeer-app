FROM node:22-alpine
LABEL org.opencontainers.image.source=https://github.com/scottie8392/mediapeer \
      org.opencontainers.image.licenses=AGPL-3.0-only

# Tailscale's static build for linux/amd64 (Unraid), checked against the checksum pkgs.tailscale.com publishes.
ARG TAILSCALE_VERSION=1.106.5
ARG TAILSCALE_SHA256=260dac5f494b7cac5f15afcf52231295e225d7d4200d3cee5af8ba53bc6ccf60

RUN apk add --no-cache ca-certificates su-exec \
 && wget -qO /tmp/tailscale.tgz "https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_amd64.tgz" \
 && echo "${TAILSCALE_SHA256}  /tmp/tailscale.tgz" | sha256sum -c - \
 && tar -xzf /tmp/tailscale.tgz -C /tmp \
 && install -m 755 "/tmp/tailscale_${TAILSCALE_VERSION}_amd64/tailscale" "/tmp/tailscale_${TAILSCALE_VERSION}_amd64/tailscaled" /usr/local/bin/ \
 && rm -rf /tmp/tailscale.tgz "/tmp/tailscale_${TAILSCALE_VERSION}_amd64"

WORKDIR /app
COPY LICENSE THIRD_PARTY_NOTICES.md package.json ./
COPY src ./src
COPY web ./web
COPY docker/entrypoint.sh /usr/local/bin/mediapeer-entrypoint

ENV MEDIAPEER_DATA=/config \
    MEDIAPEER_TAILSCALE=on

EXPOSE 8788 8789
VOLUME /config
ENTRYPOINT ["/usr/local/bin/mediapeer-entrypoint"]
CMD ["node", "src/cli.ts", "serve"]
