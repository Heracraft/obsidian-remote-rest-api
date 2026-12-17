# syntax=docker/dockerfile:1
#
# Secret-free standalone Obsidian Sync sidecar built on obsidian-headless.
# Keeps OBSIDIAN_AUTH_TOKEN and VAULT_PASSWORD out of .env and container env:
# run `docker exec -it obsidian-sync ob-setup` once to authenticate interactively
# into the persistent volumes, or supply Docker secret files via *_FILE.

FROM node:24-alpine

RUN npm install -g obsidian-headless && npm cache clean --force

COPY entrypoint.sh /usr/local/bin/sync-entrypoint
COPY ob-setup.sh /usr/local/bin/ob-setup
RUN chmod +x /usr/local/bin/sync-entrypoint /usr/local/bin/ob-setup \
  && mkdir -p /vault /home/node/.config/obsidian-headless \
  && chown -R node:node /vault /home/node/.config

ENV HOME=/home/node \
    VAULT_PATH=/vault \
    CONFIG_DIR_NAME=.obsidian

VOLUME ["/vault", "/home/node/.config"]

USER node

ENTRYPOINT ["/usr/local/bin/sync-entrypoint"]
