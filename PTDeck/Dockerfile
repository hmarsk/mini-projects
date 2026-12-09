FROM node:22-alpine
WORKDIR /app
COPY src ./src
COPY public ./public
ENV PORT=8795
ENV PTDECK_DATA_DIR=/app/data
VOLUME ["/app/data"]
EXPOSE 8795
CMD ["node", "src/server.mjs"]
