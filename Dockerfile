FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple

COPY server ./server
COPY public ./public

ENV EDGE_PATH=/usr/bin/chromium
ENV PORT=3123
EXPOSE 3123
VOLUME ["/app/data"]

CMD ["python", "server/__main__.py"]
