# ChipGO single-image runtime. Build with an empty context from the repo root:
# docker build --platform linux/amd64 -t chipgo/chipgo-toolchain:local toolchain
# A mirror must carry exactly the same ORFS digest.
# BEGIN generated toolchain
ARG ORFS_REPOSITORY=openroad/orfs
ARG VERILATOR_VERSION=5.040
ARG VERILATOR_SHA=56c7c46314adfad06dd093b77823bfd9b49ebef72342549f790718199c3e8223
ARG IVERILOG_VERSION=13.0
ARG IVERILOG_TAG=13_0
ARG IVERILOG_SHA=c897bbfa9848688982c6d5c30529fc29d68df0b9ff22ffa73bad89db73a7ce49
ARG TOOL_PATH=/OpenROAD-flow-scripts/tools/install/OpenROAD/bin:/OpenROAD-flow-scripts/tools/install/yosys/bin
FROM ${ORFS_REPOSITORY}@sha256:ee88641037a1c8e3403203bdca2b6256bf44a7957fa26719c8463ba638d76f9d AS orfs
# END generated toolchain

# Build against ORFS's own glibc and GCC. Jammy's simulator packages predate
# Verilator's timed SystemVerilog support and Icarus 13.
FROM orfs AS builder
ARG VERILATOR_VERSION
ARG IVERILOG_TAG
ARG VERILATOR_SHA
ARG IVERILOG_SHA
USER root
WORKDIR /build
ENV LC_ALL=C SOURCE_DATE_EPOCH=1750000000 PATH=/usr/bin:/bin
RUN curl -fsSL --retry 3 https://codeload.github.com/verilator/verilator/tar.gz/refs/tags/v${VERILATOR_VERSION} -o verilator.tar.gz && \
    echo "${VERILATOR_SHA}  verilator.tar.gz" | sha256sum -c - && \
    tar -xf verilator.tar.gz && cd verilator-${VERILATOR_VERSION} && autoconf && ./configure --prefix=/usr/local && \
    make -C src -j4 opt && make -C src -j3 ../bin/verilator_coverage_bin_dbg && \
    make installbin installredirect installdata VL_INST_PUBLIC_BIN_FILES="verilator_bin verilator_coverage_bin_dbg" DESTDIR=/build/stage && \
    strip /build/stage/usr/local/bin/verilator_bin /build/stage/usr/local/bin/verilator_coverage_bin_dbg && \
    install -Dm644 LICENSE /build/stage/usr/local/share/doc/verilator/LICENSE
RUN curl -fsSL --retry 3 https://archive.ubuntu.com/ubuntu/pool/universe/g/gperf/gperf_3.1-1build1_amd64.deb -o gperf.deb && \
    echo "f6701027304592fe819d219a5ee00d8b56ba4b2a05a7623dd923f1884d595042  gperf.deb" | sha256sum -c - && \
    dpkg-deb -x gperf.deb gperf && export PATH=/build/gperf/usr/bin:$PATH && \
    curl -fsSL --retry 3 https://codeload.github.com/steveicarus/iverilog/tar.gz/refs/tags/v${IVERILOG_TAG} -o iverilog.tar.gz && \
    echo "${IVERILOG_SHA}  iverilog.tar.gz" | sha256sum -c - && \
    tar -xf iverilog.tar.gz && cd iverilog-${IVERILOG_TAG} && sh autoconf.sh && \
    CXXFLAGS=-O2 CFLAGS=-O2 ./configure --prefix=/usr/local && make -j2 && make install DESTDIR=/build/stage && \
    install -Dm644 COPYING /build/stage/usr/local/share/doc/iverilog/COPYING

# Keep the ORFS toolchain, KLayout and PDKs unchanged. Only the installed
# simulator files and their licenses cross the build-stage boundary.
FROM orfs
ARG VERILATOR_VERSION
ARG IVERILOG_VERSION
ARG TOOL_PATH
USER root
COPY --from=builder /build/stage/usr/local/ /usr/local/
ENV PATH="${TOOL_PATH}:${PATH}"
RUN command -v openroad && command -v yosys && klayout -v && \
    verilator --version | grep -F "Verilator ${VERILATOR_VERSION} " && \
    iverilog -V 2>&1 | grep -F "Icarus Verilog version ${IVERILOG_VERSION} " && \
    vvp -V 2>&1 | grep -F "Icarus Verilog runtime version ${IVERILOG_VERSION} "
