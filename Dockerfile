FROM python:3.12-slim
WORKDIR /app
COPY pyproject.toml README.md ./
COPY src ./src
RUN pip install --no-cache-dir .
ENV PULSEOPS_DB=/data/pulseops.db
EXPOSE 8000
CMD ["pulseops-server"]
