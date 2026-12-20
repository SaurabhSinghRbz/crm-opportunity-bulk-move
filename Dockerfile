FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vitest.config.ts ./
COPY migrations migrations
COPY docs docs
COPY src src
COPY scripts scripts
COPY bench bench
COPY test test
RUN npm run build
CMD ["node", "dist/src/main.js"]
