FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Amazon's RDS certificates, so the database connection's SSL can be checked (used on AWS)
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /app/rds-ca.pem
ENV PORT=3000
EXPOSE 3000
USER node
CMD ["npx", "tsx", "src/server.ts"]
