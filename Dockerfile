FROM python:3.12-slim

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
COPY static ./static
COPY run.py .

ENV HOST=0.0.0.0 PORT=8000
VOLUME /app/data

CMD ["python", "run.py"]
