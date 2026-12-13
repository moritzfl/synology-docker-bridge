# Keep the runtime on Node 22 for older DSM kernels. Node 26 lists Linux 6.12+
# for x64 musl, but Virtual DSM 7.2.2 uses Linux 4.4.
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY rename-exclusive.c ./
RUN apk add --no-cache gcc musl-dev && cc -Os -Wall -Werror -o rename-exclusive rename-exclusive.c

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f AS runtime
RUN apk upgrade --no-cache && apk add --no-cache 'nodejs~22'
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/rename-exclusive ./
COPY package.json ./
COPY src ./src

EXPOSE 8799
CMD ["node", "src/server.mjs"]
