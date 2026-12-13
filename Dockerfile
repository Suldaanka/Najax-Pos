# ---------------------------------------
# Stage 1: Build Stage
# ---------------------------------------
FROM node:22-alpine AS builder

# Set the working directory
WORKDIR /app

# Copy package files
COPY package*.json ./
COPY prisma ./prisma/
# The shared package lives in this repository so the server can install it.
COPY packages ./packages/

# Install all dependencies (including devDependencies needed for build)
RUN npm install --workspaces=false

# Copy the rest of the application code
COPY . .

# Generate Prisma client and build TypeScript
ENV DATABASE_URL="postgresql://dummy:dummy@localhost:5432/dummy"
RUN npx prisma generate && npm run build

# ---------------------------------------
# Stage 2: Production Stage
# ---------------------------------------
FROM node:22-alpine

# Set the working directory
WORKDIR /app

# Set Node environment to production
ENV NODE_ENV=production

# Copy package files and prisma schema
COPY package*.json ./
COPY prisma ./prisma/
# The shared package lives in this repository so the server can install it.
COPY packages ./packages/

# Install only production dependencies
RUN npm install --omit=dev --workspaces=false

# Copy generated Prisma client from builder stage
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma

# Copy the built application from builder stage
COPY --from=builder /app/dist ./dist

# Expose the API port (defaulting to 8000, but can be overridden)
EXPOSE 8000

# Start server
CMD ["npm", "start"]
