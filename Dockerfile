# build image: podman build -t infoportal .
# run container: podman run -it --rm --name infoportal -p 8080:8080 -p 8443:8443 --env DB_HOST= --env DB_NAME= --env DB_USER= --env DB_PASSWORD= infoportal

ARG RUST_VERSION=1.101.0

#################
## build stage ##
#################
FROM rust:${RUST_VERSION} AS builder
LABEL maintainer="markus@ofterdinger.de"

# see https://github.com/hadolint/hadolint/wiki/DL4006
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Use the Rust toolchain provided by the base image; installing stable duplicates it.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
  && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
  && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_26.x nodistro main" | tee /etc/apt/sources.list.d/nodesource.list \
  && apt-get update && apt-get install -y --no-install-recommends nodejs git \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /code

# copy required resources into builder image
COPY . /code/

# build rust application
# libgit2 (git2 feature of the `built` crate) rejects the repo when .git is owned by a
# different user than the build process. Writing safe.directory to the system config
# (always read by libgit2, independent of $HOME) lets it read the git commit hash.
# Build only the shipped server; a separate cargo fetch also downloads other platforms.
RUN git config --system safe.directory '*' && cargo build --locked --release -p infoportal

WORKDIR /code/ui5

# build UI5 application
RUN npm ci && npm run build

###############
## run stage ##
###############
FROM ubuntu:26.04
RUN apt-get update && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends iputils-ping \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# copy server binary from build stage
COPY --from=builder /code/target/release/infoportal infoportal
COPY --from=builder /code/ui5/dist/ ui5/dist

# set user to non-root unless root is required for your app
USER 1001

EXPOSE 8080
EXPOSE 8443

CMD ["/app/infoportal"]
