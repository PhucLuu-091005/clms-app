# Build context: checkers/b (docker build checkers/b).
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY checker_b.py checker_b_app.py ./
RUN useradd --system --no-create-home checker
USER checker
EXPOSE 3302
CMD ["uvicorn", "checker_b_app:app", "--host", "0.0.0.0", "--port", "3302"]
