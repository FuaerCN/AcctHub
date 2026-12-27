FROM postgres:16-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv python3-psycopg2 python3-psutil ca-certificates \
 && python3 -m venv --system-site-packages /opt/patroni \
 && /opt/patroni/bin/pip install --no-cache-dir "patroni[etcd3]==5.0.0"
COPY patroni.yml /etc/patroni.yml
USER postgres
ENTRYPOINT ["/opt/patroni/bin/patroni", "/etc/patroni.yml"]
