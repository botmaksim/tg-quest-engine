FROM python:3.11-slim

WORKDIR /app

ENV PYTHONUNBUFFERED=1
ENV QUEST_DATA_DIR=/app/data

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY quest_engine.py telegram_bot.py ./
COPY quests/ ./quests/

RUN mkdir -p /app/data
VOLUME ["/app/data"]

CMD ["python", "telegram_bot.py"]
