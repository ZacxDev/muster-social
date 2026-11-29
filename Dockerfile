# syntax=docker/dockerfile:1

# muster-social as a container, for the venues that need no browser
# (instagram and facebook, through the Graph API). The image carries no
# browser: the x and linkedin venues drive a signed-in browser profile and
# run on your own machine instead (README "Install").
#
# It runs the TypeScript sources directly, as `npm start` does: Node 24
# strips the types, so there is no build step and no dev dependency in the
# image. `docker run IMAGE run --config …` is the daemon; any other command
# (`pair`, `status`, `resolve`, `check-once`, `help`) runs the same way, e.g.
# through `kubectl exec`, since `muster-social` is on PATH.

# pinned by the multi-arch index digest; bump tag and digest together
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
# playwright-core is a dependency of the browser venues; it downloads no
# browser, and is loaded only when a browser venue is enabled.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/ ./src/
COPY LICENSE README.md ./
RUN printf '#!/bin/sh\nexec node /app/src/cli.ts "$@"\n' > /usr/local/bin/muster-social \
 && chmod 0755 /usr/local/bin/muster-social
# Numeric, non-root (the image's `node` user). /bin/sh stays: an orchestrator
# may wait in a shell loop for the pairing token before starting `run`.
USER 1000:1000
ENTRYPOINT ["muster-social"]
CMD ["help"]
