# 一年级任务单 · Docker 镜像（云端部署用）
# 打印引擎使用 Linux Chromium（自动探测 /usr/bin/chromium），
# 中文字体使用 Noto CJK，保证 PDF 里汉字正常。
FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium fonts-noto-cjk ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV EDGE_PATH=/usr/bin/chromium
ENV HOST=0.0.0.0
ENV PORT=3123
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=1

WORKDIR /app
COPY package.json ./
COPY node_modules ./node_modules
COPY server ./server
COPY public ./public

# 数据目录（任务单/设置/图片）挂载为卷以持久化
VOLUME ["/app/data"]

EXPOSE 3123
CMD ["node", "server/index.js"]
