# Playwright's image ships Chromium and its system libraries. Keep the tag in step with package.json's playwright version.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm i --no-save playwright@1.63.0
COPY src ./src
COPY bin ./bin
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0
EXPOSE 8080
USER pwuser
CMD ["node", "--no-warnings", "bin/server.js"]
