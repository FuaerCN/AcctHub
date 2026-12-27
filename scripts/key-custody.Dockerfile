ARG BASE
FROM ${BASE} AS publisher
USER root
RUN apt-get update -qq && apt-get install -y --no-install-recommends python3-pykcs11 && rm -rf /var/lib/apt/lists/*
COPY scripts/key-custody.mjs scripts/key-custody-p11.py ./scripts/
USER node
CMD ["node","scripts/key-custody.mjs","sync"]

FROM publisher AS lab
USER root
RUN apt-get update -qq && apt-get install -y --no-install-recommends softhsm2 && rm -rf /var/lib/apt/lists/*
USER node

FROM publisher AS final
