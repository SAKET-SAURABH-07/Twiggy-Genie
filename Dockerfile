# Build stage compiles TypeScript; runtime stage copies only production code and
# the drizzle/ and data/ assets needed by dist/db/paths.js.
FROM node:24.23.0-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:24.23.0-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
# Runtime assets resolved from dist/db/paths.js (../../drizzle and ../../data/...).
# Migrations need the SQL files plus meta/_journal.json; the dataset loader reads
# only the two validated JSON files (never the ignored CSV exports).
COPY drizzle ./drizzle
COPY data/source/twiggy_genie_v1/restaurants.json data/source/twiggy_genie_v1/dishes.json ./data/source/twiggy_genie_v1/
COPY src/web ./src/web
COPY start.sh ./
USER node
EXPOSE 3000
CMD ["node", "dist/server/index.js"]
