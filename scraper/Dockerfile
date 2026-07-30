# BR product scraper — Patchright + real Google Chrome, headful under Xvfb.
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    SCRAPER_PROFILE_DIR=/data/profiles \
    SCRAPER_CACHE_DIR=/data/cache

WORKDIR /app

# Xvfb for headful Chrome in a container; xauth/fonts for rendering.
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb xauth curl ca-certificates fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

COPY scraper/requirements.txt /app/scraper/requirements.txt
RUN pip install -r /app/scraper/requirements.txt

# Install real Google Chrome (channel="chrome") + its OS deps.
RUN patchright install --with-deps chrome

COPY scraper /app/scraper
RUN chmod +x /app/scraper/entrypoint.sh

EXPOSE 8090

# Headful Chrome under Xvfb; single worker (one browser context at a time).
CMD ["/app/scraper/entrypoint.sh"]
