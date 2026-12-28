ARG FROM_REPO=ghcr.io/aidronemap/aidm:0.5.0

# Build stage. It runs on the target platform, so Bun compiles natively and
# downloads nothing. Keep the Bun version equal to .bun-version.
FROM oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e AS build
WORKDIR /src
COPY package.json bun.lock .bun-version ./
RUN bun install --frozen-lockfile --production
COPY . .
RUN scripts/build.sh /out/aidm-api

FROM ${FROM_REPO}

# Image metadata. Keep the version equal to "version" in package.json.
LABEL org.opencontainers.image.source="https://github.com/AIDroneMap/aidm-api" \
      org.opencontainers.image.version="2.9.0" \
      org.opencontainers.image.licenses="AGPL-3.0" \
      org.opencontainers.image.title="AIDM API" \
      org.opencontainers.image.description="REST task API and AIDM photogrammetry engine in one image. Based on NodeODX and ODX."

EXPOSE 3000

USER root

WORKDIR /var/www

COPY --from=build /out/aidm-api /var/www/aidm-api
COPY config-default.json /var/www/
COPY public /var/www/public
COPY helpers /var/www/helpers
COPY scripts /var/www/scripts
COPY docs/swagger.json /var/www/docs/swagger.json
# The sample files of test mode. Keep the list equal to the one in .dockerignore.
COPY tests/odm_options.json /var/www/tests/odm_options.json
COPY tests/odm_output.txt /var/www/tests/odm_output.txt
COPY tests/processing_results /var/www/tests/processing_results

RUN for i in $(seq 1 20); do \
        apt-get update && apt-get install -y curl unzip p7zip-full && break; \
        echo "apt-get failed, retrying... ($i/20)"; \
        sleep 30; \
    done && \
    command -v curl >/dev/null && command -v unzip >/dev/null && command -v 7z >/dev/null && \
    rm -rf /var/lib/apt/lists/* && \
    ln -s /code/SuperBuild/install/bin/untwine /usr/bin/untwine && \
    ln -s /code/SuperBuild/install/bin/entwine /usr/bin/entwine && \
    ln -s /code/SuperBuild/install/bin/pdal /usr/bin/pdal && \
    mkdir -p tmp data tests/data && /var/www/aidm-api --powercycle && /var/www/aidm-api --test --powercycle

ENTRYPOINT ["/var/www/aidm-api"]
