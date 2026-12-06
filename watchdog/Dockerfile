# Build context: watchdog (docker build watchdog).
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY watch.py .
# Runs as root: the mounted Docker socket belongs to root (gid 0), and that socket is root-equivalent anyway (D9-6).
CMD ["python", "-u", "watch.py"]
