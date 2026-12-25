# Build for linux/amd64 with the signed ubuntu-runtime.tar as tools.tar.
FROM ubuntu@sha256:59ece4bf6b7ecc5850550e13c2703fd252715fa4b0108bddb402651f68274c4c
RUN apt-get -o Acquire::Retries=3 update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    python3 libqt5printsupport5t64 libqt5xml5t64 libqt5network5t64 libqt5svg5 \
    libqt5multimedia5 libqt5multimediawidgets5 libcrypt1 && rm -r /var/lib/apt/lists/*
RUN --mount=type=bind,source=tools.tar,target=/tools.tar \
    echo 'e8cf453d53d4d6c5cab910a0d8189ad0b578fd67ba853e902bf43bee20e48ef3  /tools.tar' | sha256sum -c - && \
    mkdir -p /usr/local/lib/chipgo && python3 -c 'import tarfile; t=tarfile.open("/tools.tar"); t.extractall("/usr/local/lib/chipgo", members=[m for m in t if m.name.startswith("./klayout/") or m.name=="./bin/docker"],filter="fully_trusted")' && \
    ln -s /usr/local/lib/chipgo/bin/docker /usr/local/bin/docker && docker --version
ENV CHIPGO_KLAYOUT_ROOT=/usr/local/lib/chipgo/klayout PYTHONDONTWRITEBYTECODE=1 HOME=/tmp
# Rootful Linux bind mounts must retain the invoking user's ownership.
RUN unlink /usr/local/bin/docker && printf '%s\n' '#!/bin/sh' \
    'if [ "$1" = run ] && [ -n "$CHIPGO_DOCKER_USER" ]; then' \
    '  shift; exec /usr/local/lib/chipgo/bin/docker run --user "$CHIPGO_DOCKER_USER" -e HOME=/tmp "$@"' \
    'fi' 'exec /usr/local/lib/chipgo/bin/docker "$@"' > /usr/local/bin/docker && chmod 755 /usr/local/bin/docker
