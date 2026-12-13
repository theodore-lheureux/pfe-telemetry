# syntax=docker/dockerfile:1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e
FROM scratch AS artifact
ARG TARGETARCH
ARG RECOUNT_ARTIFACT_DIR=.state/artifacts/${TARGETARCH}
COPY --chmod=0555 ${RECOUNT_ARTIFACT_DIR}/bin/recount-collector /recount-collector

FROM debian:trixie-slim@sha256:a99cfc517144bc59b1978475ec53b46ecabec7e43635402ee5b77cc54cd1b20a AS runtime
# The HTTP client loads the system trust store for enrollment and HTTPS exports.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=artifact /recount-collector /usr/local/bin/recount-collector
COPY apps/collector/NOTICE-NVIDIA /usr/share/doc/recount-collector/NOTICE-NVIDIA
COPY crates/nvidia-dcgm/NOTICE /usr/share/doc/recount-collector/NOTICE-DCGM
COPY crates/nvidia-dcgm/LICENSE-APACHE /usr/share/doc/recount-collector/LICENSE-APACHE
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/recount-collector"]
