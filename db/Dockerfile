# Patroni and HAProxy from the Debian and PGDG apt repositories the postgres image already trusts.
FROM postgres:16
RUN apt-get update \
 && apt-get install -y --no-install-recommends patroni python3-etcd haproxy \
 && rm -rf /var/lib/apt/lists/*
COPY patroni.yml post-bootstrap.sh haproxy.cfg /etc/clms-db/
USER postgres
ENTRYPOINT []
CMD ["patroni", "/etc/clms-db/patroni.yml"]
