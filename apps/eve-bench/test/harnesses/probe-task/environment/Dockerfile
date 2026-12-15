# certs/ is written by test/harnesses/harnesses.test.ts before the task image builds.
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates procps \
  && rm -rf /var/lib/apt/lists/*
COPY certs/ca.pem /usr/local/share/ca-certificates/eve-bench-probe-ca.crt
RUN update-ca-certificates
# Node and Bun CLIs add NODE_EXTRA_CA_CERTS to their bundled roots; Python and Rust CLIs read the
# system bundle, which still holds every public root, so setup downloads keep working.
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/eve-bench-probe-ca.crt \
  SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
WORKDIR /app
