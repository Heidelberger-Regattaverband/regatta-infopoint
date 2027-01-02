# build image: podman build -t infoportal .
# run container: podman run -it --rm --name infoportal -p 8080:8080 -p 8443:8443 --env DB_HOST= --env DB_NAME= --env DB_USER= --env DB_PASSWORD= infoportal

# This is a multi-stage build: the named stages are temporary build environments,
# not separate applications. Only the last stage becomes the shipped image.
#
# Build flow (arrows indicate files/artifacts passed between stages):
#   planner ------> dependencies ------> builder ------> final image
#   frontend-deps ----------------------> builder (node_modules)
# All stages except the final image start from the shared "chef" environment.
#
# Why split the build? Docker caches instruction results as layers. Copying all
# sources before installing/compiling dependencies would invalidate those layers
# on every commit. Here, dependency layers depend on dependency/build metadata,
# so ordinary source changes can reuse them. The workflow saves these layers in
# GitHub Actions cache because each GitHub-hosted runner starts fresh.
# The first build fills the cache; later builds benefit when dependencies match.

ARG RUST_VERSION=1.101.0
ARG CARGO_CHEF_VERSION=0.1.79

#######################################
## 1. chef: shared build environment ##
#######################################
FROM rust:${RUST_VERSION} AS chef
# Make the global version argument available to RUN instructions in this stage.
ARG CARGO_CHEF_VERSION
LABEL maintainer="markus@ofterdinger.de"

# see https://github.com/hadolint/hadolint/wiki/DL4006
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Use the Rust toolchain provided by the base image; installing stable duplicates it.
# Add Node.js for the frontend build and Git for the server's commit metadata.
# No application sources have been copied yet, so this setup is reusable.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
  && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
  && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_26.x nodistro main" | tee /etc/apt/sources.list.d/nodesource.list \
  && apt-get update && apt-get install -y --no-install-recommends nodejs git \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

# cargo-chef is a build-only helper that turns Rust dependencies into a cacheable
# Docker layer. Pin its version; it is not included in the final runtime image.
RUN cargo install --locked --version "${CARGO_CHEF_VERSION}" cargo-chef

WORKDIR /code

############################################
## 2. planner: describe Rust dependencies ##
############################################
# cargo chef prepare scans the workspace and writes recipe.json, containing
# Cargo manifests, the lockfile, targets, and build configuration. It does not
# compile the application. It needs the source tree to discover Cargo targets,
# but Rust source contents are not stored in the recipe.
# This stage can rerun on every commit while still producing the same recipe.
FROM chef AS planner
COPY . /code/
RUN cargo chef prepare --recipe-path recipe.json

###############################################
## 3. frontend-deps: install npm dependencies ##
###############################################
# Start from chef, not planner: this stage does not need application sources.
# Copy only the npm manifest and lockfile before npm ci. Editing frontend or
# Rust sources therefore does not invalidate the cached node_modules layer.
FROM chef AS frontend-deps
WORKDIR /code/ui5
COPY ui5/package.json ui5/package-lock.json ./
RUN npm ci

#################################################
## 4. dependencies: compile Rust dependencies ##
#################################################
# Start from the clean chef environment and copy ONLY the planner's recipe,
# not its source tree. If the recipe is unchanged, Docker can reuse this layer
# even when the planner reran because application sources changed.
# cargo chef cook creates temporary stub crates from the recipe and compiles
# their external dependencies into /code/target. The real sources replace the
# stubs in the next stage; this is not yet the real server build.
FROM chef AS dependencies
COPY --from=planner /code/recipe.json recipe.json
# The release profile is needed for the shipped infoportal binary.
# npm run build also compiles export_bindings tests in the debug profile.
# Cache both profiles' dependencies here, without executing any tests or
# contacting the database. --locked keeps the project lockfile unchanged.
RUN cargo chef cook --locked --release -p infoportal --recipe-path recipe.json \
  && cargo chef cook --locked --tests -p db -p aquarius -p infoportal --recipe-path recipe.json

######################################################
## 5. builder: compile the real server and frontend ##
######################################################
# Inherit the compiled Rust dependencies, then overwrite the temporary stub
# workspace with the real sources. Source changes invalidate the build below,
# but not the dependency layer above. Keep the same /code directory so Cargo
# can reuse the compiled dependencies in /code/target.
# The build context also includes .git for the server's commit metadata.
FROM dependencies AS builder
COPY . /code/

# build rust application
# libgit2 (git2 feature of the `built` crate) rejects the repo when .git is owned by a
# different user than the build process. Writing safe.directory to the system config
# (always read by libgit2, independent of $HOME) lets it read the git commit hash.
# Build only the shipped server; a separate cargo fetch also downloads other platforms.
RUN git config --system safe.directory '*' && cargo build --locked --release -p infoportal

WORKDIR /code/ui5

# Reuse node_modules from frontend-deps instead of running npm ci again.
# Keep the normal frontend build: regenerate contracts from real Rust types,
# run the TypeScript check, and create the UI5 assets in /code/ui5/dist.
COPY --from=frontend-deps /code/ui5/node_modules/ node_modules/
RUN npm run build

###############################################
## 6. final image: runtime files only ##
###############################################
# Start fresh from Ubuntu: build tools, cargo-chef, source code, node_modules,
# and compiled dependency caches stay in the temporary build stages.
FROM ubuntu:26.04
RUN apt-get update && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends iputils-ping \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# Copy only the finished server binary and frontend assets from builder.
COPY --from=builder /code/target/release/infoportal infoportal
COPY --from=builder /code/ui5/dist/ ui5/dist

# set user to non-root unless root is required for your app
USER 1001

EXPOSE 8080
EXPOSE 8443

CMD ["/app/infoportal"]
