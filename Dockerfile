# Backend Dockerfile

# hardened_malloc build stage - security-focused memory allocator (GrapheneOS)
# NOTE: Requires host vm.max_map_count >= 1048576:
#   sysctl -w vm.max_map_count=1048576  (host)  or  docker-compose sysctls
FROM node:24.22.1-alpine AS hardened-malloc
RUN apk add --no-cache git build-base linux-headers
RUN git clone --depth 1 https://github.com/GrapheneOS/hardened_malloc.git /hardened_malloc
WORKDIR /hardened_malloc
# CONFIG_NATIVE=false  - portable build for Alpine/musl (no host-specific CET/AVX instructions)
# CONFIG_CXX_ALLOCATOR=false - skips libstdc++ linkage so the .so has no extra runtime deps
RUN make CONFIG_NATIVE=false CONFIG_CXX_ALLOCATOR=false

FROM node:24.22.1-alpine AS base

# Install dependencies only when needed
FROM base AS deps
RUN apk add --no-cache libc6-compat python3 make g++
WORKDIR /app

# Copy package files
COPY package*.json ./
COPY vendor ./vendor

# Skip Puppeteer's bundled Chrome download - we use system Chromium at runtime
ENV PUPPETEER_SKIP_DOWNLOAD=true

# Install all dependencies (including devDependencies for build)
RUN npm ci --omit=dev && npm cache clean --force

# Rebuild the source code only when needed
FROM base AS builder
RUN apk add --no-cache python3 make g++
WORKDIR /app

# Copy package files for full installation
COPY package*.json ./
COPY vendor ./vendor

# Skip Puppeteer's bundled Chrome download - not needed at build time
ENV PUPPETEER_SKIP_DOWNLOAD=true

# Install all dependencies including devDependencies
RUN npm ci

# Copy source code
COPY . .

# Build the application
RUN npm run build

# Production image
FROM base AS runner
WORKDIR /app

# Copy hardened_malloc before LD_PRELOAD is active so the library exists
# for all subsequent RUN instructions in this stage
COPY --from=hardened-malloc /hardened_malloc/out/libhardened_malloc.so /usr/local/lib/libhardened_malloc.so

ENV NODE_ENV=production
ENV LD_PRELOAD=/usr/local/lib/libhardened_malloc.so
ENV TZ=Asia/Seoul

# Install system Chromium for Puppeteer
# - chromium:      headless browser
# - nss:           SSL/TLS support
# - freetype:      font rasterisation
# - harfbuzz:      text shaping
# - ttf-freefont:  basic Unicode font coverage
# - tini:          minimal init process (zombie reaping for PID 1)
# PUPPETEER_EXECUTABLE_PATH tells puppeteer to use this binary instead of the
# bundled Chrome that was skipped during npm install.
RUN apk add --no-cache chromium nss freetype harfbuzz ttf-freefont tzdata tini && \
  cp /usr/share/zoneinfo/Asia/Seoul /etc/localtime && \
  echo "Asia/Seoul" > /etc/timezone
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser
ENV PUPPETEER_SKIP_DOWNLOAD=true

# Create a non-root user
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nestjs -u 1001

# Copy the built application
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package*.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/vendor ./vendor

# Create data and private delivery-log directories before initializing named volumes.
RUN mkdir -p /app/data /app/logs/notification-deliveries \
    && chmod 0700 /app/logs/notification-deliveries \
    && chown -R nestjs:nodejs /app/data

# Change ownership of the app directory
RUN chown -R nestjs:nodejs /app

# Remove SUID/SGID bits from binaries to prevent privilege escalation
RUN find /bin /usr/bin /usr/local/bin -xdev \( -perm /4000 -o -perm /2000 \) -exec chmod -s {} + 2>/dev/null || true

USER nestjs

# Expose port
EXPOSE 3001

ENV PORT=3001

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3001/api/health', (res) => { process.exit(res.statusCode === 200 ? 0 : 1) })" || exit 1

# Start the application
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main"]
