FROM node:24-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
ENV PORT=4000
ENV ENABLE_EVAL_HOOKS=true
ENV PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test

EXPOSE 4000

CMD ["node", "dist/server.js"]
